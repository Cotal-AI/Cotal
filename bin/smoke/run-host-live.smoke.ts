/**
 * Manager-hosted workflow runs (SPEC 14.3) against the REAL manager and the REAL runtime host:
 * `run-start` / `run-resume` / `run-answer` / `run-status` / `run-ps` served on the ep rails, the
 * drive hosted in the manager's process under its own per-run credential, and a manager restart
 * taking a parked run back from its journal.
 *
 * Phase A is a JWT-auth broker: the caller is an `agent` credential carrying `capabilities: [run]`
 * and nothing else, so every reach the family needs is proven from the rows that capability mints.
 * The credential is an ISSUANCE (SPEC 13.15): its rails carry a generation, and a hosted run is
 * admitted under the ceiling that generation was issued for (SPEC 14.8).
 * Phase B is an open broker driven through the shipped `cotal run` client, the path a demo mesh
 * takes. Lives under bin/smoke because it composes the manager AND the runtime (implementations
 * never import each other; the composition root does).
 *
 * Needs nats-server on PATH. Run: pnpm smoke:run-host-live
 */
import { execFile as execFileProc, spawn as spawnProc, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as deadline } from "node:timers/promises";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { workspaceSecretStore } from "@cotal-ai/workspace";
import { holdRunScan } from "./_run-scan-hold.js";

const home = mkdtempSync(join(tmpdir(), "cotal-runhost-home-"));
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
process.env.COTAL_HOME = home;

const { connect, headers } = await import("@nats-io/transport-node");
const {
  createSpaceAuth, mintCreds, newIdentity, mintLifecycleUid, standaloneConnectOpts, setupSpaceStreams,
  probeConnect, resolveService, invokeCommand, DEV_OWNER, LANG_PROBLEM_DETAIL_KIND, principalKey,
  openRecordsBucket, readCheckpointAnswer, recordCheckpointAnswer, newTakeoverId, runDriverCaller, RUN_ACTIVATION_WAIT_MS, RUN_LAUNCH_DEADLINE_MS,
  mintGeneration, mintAcceptedToken, withIssuerSession, readRunAdmission, EP_UNBOUND_CALLER_AUTHORITY,
  issuedPermitsSubject, issuedPermitsPattern, chatSubject, registry, eventChannel, LEASE_TTL_MS,
  instanceOnlyManagerCapabilities, runCallerCapabilities, createRunAdmission, admissionBucket,
  activateRun, wfjSubject, createRunSpec, recordRunProgram, readRunRecord, recordsBucket, startTimerWriter, writeRunStatus,
} = await import("../../packages/core/dist/index.js");
const { jetstream, jetstreamManager } = await import("@nats-io/jetstream");
type EpCallerT = import("@cotal-ai/core").EpCaller;
type EpServeContextT = import("@cotal-ai/core").EpServeContext;
type ReplyT = import("@cotal-ai/core").EndpointReply;
type RunStatusViewT = import("@cotal-ai/core").RunStatusView;
type RunListRowT = import("@cotal-ai/core").RunListRow;
type RunJournalRowT = import("@cotal-ai/core").RunJournalRow;
type ConnectorT = import("@cotal-ai/core").Connector;
type LaunchOptsT = import("@cotal-ai/core").LaunchOpts;
type LaunchSpecT = import("@cotal-ai/core").LaunchSpec;
const { authDir, saveSpaceAuth, recordMesh, removeMesh, spaceSegment, userAuthStateDir } = await import("@cotal-ai/workspace");
const { agentLifecycleSecretFilePaths } = await import("@cotal-ai/workspace");
const { Manager, RunHosting } = await import("../../implementations/manager/dist/index.js");
// Importing the runtime is what registers the `cotal-lang` run host the manager resolves.
const { runWorkflow, RunJournalStore } = await import("../../implementations/runtime/dist/index.js");
// Importing auth registers the provider the Manager on the user-marked workspace needs to start.
await import("@cotal-ai/auth");
const { MeshAgent } = await import("@cotal-ai/connector-core");
const { bootBroker } = await import("../../implementations/manager/smoke/_boot-broker.js");
// The delivery daemon: the liveness oracle a manager restart on an auth mesh verify-evicts through
// (SPEC 13.1), and the timer writer a checkpoint's deadline schedule is armed by.
const { bootDeliveryDaemon } = await import("../../implementations/manager/smoke/_boot-delivery.js");
const { recordOwnedSeat, awaitSeatsExited, killVerifiedSeats } = await import("./_owned-seats.js");
type OwnedSeatT = import("./_owned-seats.js").OwnedSeat;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const execFile = promisify(execFileProc);

let pass = 0, fail = 0;
const c = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};
const denied = (e: unknown): boolean => /permissions? violation/i.test(String((e as Error)?.message));
const until = async <T>(read: () => Promise<T | undefined>, ms: number): Promise<T | undefined> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined || Date.now() > deadline) return v;
    await wait(200);
  }
};
const within = <T>(task: Promise<T>, ms: number, message: string): Promise<T> =>
  Promise.race([task, deadline(ms, undefined, { ref: false }).then(() => { throw new Error(message); })]);
async function waitForRunGate(call: (command: string, args: Record<string, unknown>) => Promise<ReplyT>): Promise<void> {
  const missing = await until(async () => {
    const reply = await call("run-resume", { runId: `run-${"0".repeat(32)}` });
    return reply.error?.code === "unavailable" ? undefined : reply;
  }, 15_000);
  if (missing?.error?.code !== "not-found") throw new Error(`run gate did not open: ${JSON.stringify(missing)}`);
}

const PURE = 'const xs = [1, 2, 3];\nlog("doubled", xs.map((x) => x * 2));\n';
const CHECKPOINT = 'const d = await checkpoint("approve", "Ship it?");\nlog("resolved", d.status);\n';
const ASK_TWO = 'const asked = await spawn("asked");\nconst other = await spawn("other");\nconst v = await ask(asked, { name: "size", schema: { estimate: "number" }, deadline: "2m" });\nlog("resolved", v.estimate, other.agent);\n';
const BROKEN = 'log("unclosed"\n';
const COMPUTED_PLACEMENT = 'const id = "abcdefghijklmnopqrstuvwxyz"; await spawn("a", { placement: { endpoint: "manager", instanceId: id } });\n';
const TRAILING_SPREAD_PLACEMENT = 'const extra = { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } }; await spawn("a", { placement: { endpoint: "manager", instanceId: "abcdefghijklmnopqrstuvwxyz" }, ...extra });\n';
const CONDITIONAL_OPTIONS_PLACEMENT = 'const which = true; await spawn("a", which ? { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } } : { placement: { endpoint: "manager", instanceId: "abcdefghijklmnopqrstuvwxyz" } });\n';
const VARIABLE_OPTIONS_PLACEMENT = 'let opts = { placement: { endpoint: "manager", instanceId: "abcdefghijklmnopqrstuvwxyz" } }; opts = { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } }; await spawn("a", opts);\n';
const FUNCTION_OPTIONS_PLACEMENT = 'function options() { return { placement: { endpoint: "other", instanceId: "zzzzzzzzzzzzzzzzzzzzzzzzzz" } }; } await spawn("a", options());\n';

const kids: ChildProcess[] = [];
const scratch: string[] = [home];
let rc = 1;

// Seat processes this suite's managers spawned, each recorded with its start identity from the
// managers' own handles. `_owned-seats.ts` judges them by the shipped identity rule.
const ownedSeats: OwnedSeatT[] = [];

// ── Phase A: JWT-auth broker, the `run` capability alone ─────────────────────────────────────
const spaceA = `runhost-${Math.random().toString(36).slice(2, 8)}`;
const auth = await createSpaceAuth(spaceA);
const brokerA = await bootBroker(auth);
async function seedCompletedHistory(): Promise<void> {
  const instanceId = mintLifecycleUid();
  const now = Date.now();
  const pins = { seed: "history", startedAt: now, yieldEvery: 1, stepBudget: 1, effectCeiling: 1, languageVersion: "1" };
  // Two keys per run put the inherited checkpoint records on a later batch page.
  for (let i = 0; i < 520; i++) {
    const runId = `run-history-${i}`;
    const takeoverId = newTakeoverId();
    const creds = await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId, takeoverId, instanceId, epoch: 1 } });
    const writer = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const kv = await openRecordsBucket(writer, spaceA);
      const observedSpecRevision = await createRunSpec(kv, "manager", runId, { pins, createdAt: now });
      await writeRunStatus(kv, "manager", runId, { observedSpecRevision, state: "completed", holder: `fixture.${takeoverId}`, epoch: 1, fencingToken: 1, journalHigh: 1, at: now });
    } finally { await writer.close(); }
  }
}
const wsA = mkdtempSync(join(tmpdir(), "cotal-runhost-wsA-"));
scratch.push(wsA);
mkdirSync(join(wsA, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(wsA), auth);
for (const name of ["asked", "other"])
  writeFileSync(join(wsA, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\nagent: run-answer-stub\ncapabilities: []\n---\n`);
const stub = resolve("implementations/manager/smoke/e2e-stub.mjs");
const envFor = (o: LaunchOptsT): Record<string, string> => ({
  COTAL_SPACE: o.space,
  COTAL_SERVERS: String(o.servers ?? brokerA.servers),
  COTAL_CREDS: String(o.creds),
  COTAL_ID: String(o.id),
  COTAL_NAME: o.name,
  PATH: process.env.PATH ?? "",
  ...(o.lifecycleUid ? { COTAL_LIFECYCLE_UID: o.lifecycleUid } : {}),
});
const runAnswerStub: ConnectorT = {
  kind: "connector", name: "run-answer-stub", requires: ["node"], eventChannel,
  buildLaunch: (o): LaunchSpecT => ({ command: "node", args: [stub], env: envFor(o) }),
};
registry.register(runAnswerStub);

let mgr: InstanceType<typeof Manager> | undefined;
let mgrB: InstanceType<typeof Manager> | undefined;
let nc: Awaited<ReturnType<typeof connect>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let successorRelay: Awaited<ReturnType<typeof holdRunScan>> | undefined;
try {
  await setupSpaceStreams({ servers: brokerA.servers, space: spaceA, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  recordMesh({ space: spaceA, server: brokerA.servers, root: wsA, mode: "auth", ts: new Date().toISOString() });
  const startFile = join(wsA, "start.cotal.js");
  writeFileSync(startFile, PURE);
  const noManager = await execFile(process.execPath, [resolve("bin/dist/cotal.js"), "r", "start", startFile, "--json"], {
    cwd: wsA, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" }, timeout: 30_000,
  }).catch((error: { code?: number; stdout?: string }) => error);
  const noManagerError = JSON.parse(noManager.stdout || "{}").error;
  c("A0. Hosted start still points to the manager on a static-auth mesh without one",
    "code" in noManager && noManager.code === 2 && noManagerError?.code === "TARGET_UNAVAILABLE"
      && noManagerError?.remedy.endsWith("a stack started with --no-manager has none"), noManager);
  delivery = await bootDeliveryDaemon({
    space: spaceA, servers: brokerA.servers, auth,
    reloadStoreIdentity: workspaceSecretStore(wsA).identity,
  });
  const deliveryBootAt = Date.now();
  mgr = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
  await mgr.start();

  const id = newIdentity();
  const uid = mintLifecycleUid();
  // An issued caller: the mint stages and releases its evidence over an issuer session before the
  // material exists, and the caller carries the generation so its requests ride `ep.v1`. The
  // evidence names no lifecycle source (this credential has no ledger family), so its liveness
  // is the credential's own expiry. Like a seat spawned with its event plane, it posts its own
  // event channel, and it holds the worker role as a capability and one endpoint command, so a run
  // it starts may hand all three on (SPEC 14.8, 13.15).
  const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
  const caller: EpCallerT = { owner: DEV_OWNER, actor: id.id, uid, generation: issued.generation } as EpCallerT;
  const creds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
    mintCreds(auth, id, "agent", { lifecycleUid: uid, capabilities: ["run", "role:worker"], endpointCapabilities: [{ endpoint: "com.example.orders", command: "list" }], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: id.id })], expiresInSeconds: 3600, issued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
  nc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  const service = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
  const call = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
    (await invokeCommand(nc!, spaceA, service, command, args, {
      deadlineMs: 30_000, currentEpoch: async () => 0,
      ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
    })).reply;
  const status = async (runId: string): Promise<RunStatusViewT | undefined> => {
    const r = await call("run-status", { runId });
    return r.ok ? r.data as RunStatusViewT : undefined;
  };
  const stateOf = (v: RunStatusViewT | undefined) => v?.status?.state;
  type StepRow = Extract<RunJournalRowT, { kind: "step" }>;
  const pending = (v: RunStatusViewT | undefined, asks: string): StepRow | undefined =>
    v?.journal.find((r): r is StepRow => r.kind === "step" && r.state === "pending" && r.asks === asks);
  const pendingStep = (v: RunStatusViewT | undefined, step: string): StepRow | undefined =>
    v?.journal.find((r): r is StepRow => r.kind === "step" && r.state === "pending" && r.step === step);
  await waitForRunGate(call);

  console.log("A1. a program that does not validate is refused with the language's own records");
  {
    const r = await call("run-start", { source: BROKEN, file: "broken.cotal.js" });
    const details = ((r.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string }>;
    c("run-start refuses an invalid program as bad-request", r.ok === false && r.error?.code === "bad-request", r.error);
    c("and the refusal carries each problem as an ai.cotal.lang.problem detail with its code",
      details.length > 0 && details.every((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && /^L\d{4}$/.test(String(d.code))), details);
    const wheres = details.map((d) => (d as { where?: { file?: unknown; line?: unknown; frame?: unknown } }).where);
    c("each problem names its file and line and carries no rendered source frame (the caller holds the source)",
      wheres.every((w) => typeof w?.file === "string" && typeof w.line === "number" && !("frame" in (w as object))), wheres);
    const syntaxFile = "syntax.cotal.js";
    writeFileSync(join(wsA, syntaxFile), "const answer = 42\nconst broken =\n  )\n");
    const startSyntax = (mode: "--json" | "--plain") => execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", "start", "--file", syntaxFile, mode], {
      cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, timeout: 30_000,
    }).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { code: number; stdout: string; stderr: string }) => error);
    const syntaxJson = await startSyntax("--json");
    const syntax = (() => { try { return JSON.parse(syntaxJson.stdout); } catch { return undefined; } })();
    const problem = syntax?.error?.cause?.detail?.[0];
    c("hosted start JSON carries the syntax diagnostic and writes nothing to stderr",
      syntaxJson.code === 1 && syntaxJson.stderr === "" && syntax?.outcome === "refused" && syntax.error?.code === "SCHEMA_INVALID"
        && syntax.error.cause?.code === "bad-request" && syntax.error.cause.detail?.length === 1
        && problem?.kind === LANG_PROBLEM_DETAIL_KIND && problem.code === "L1008" && problem.title === "Invalid syntax or newline hazard"
        && problem.where?.file === syntaxFile && problem.where.line === 3 && problem.where.column === 3
        && problem.cause?.includes("Unexpected token") && problem.fix === "Fix the syntax at the marked position.", syntaxJson);
    const syntaxPlain = await startSyntax("--plain");
    c("hosted start still prints the language problem in plain mode", syntaxPlain.code === 1 && syntaxPlain.stdout === ""
      && syntaxPlain.stderr.includes("L1008 Invalid syntax or newline hazard (syntax.cotal.js:3:3)")
      && syntaxPlain.stderr.includes("fix: Fix the syntax at the marked position."), syntaxPlain);
    const ps = await call("run-ps");
    c("nothing was recorded for it", ps.ok === true && (ps.data as RunListRowT[]).length === 0, ps.data);
  }

  console.log("A1a. hosted placement authority must be literal before credential minting");
  {
    const computed = await call("run-start", { source: COMPUTED_PLACEMENT, file: "computed-placement.cotal.js" });
    const details = ((computed.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string; cause?: string }>;
    c("run-start refuses a computed placement before hosted credential minting",
      computed.ok === false && computed.error?.code === "bad-request"
        && details.some((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && d.code === "L3048" && String(d.cause).includes("manager must mint")), computed.error);
    const ps = await call("run-ps");
    c("the computed placement recorded no run",
      ps.ok === true && (ps.data as RunListRowT[]).length === 0, ps.data);

    const spread = await call("run-start", { source: TRAILING_SPREAD_PLACEMENT, file: "trailing-spread-placement.cotal.js" });
    const spreadDetails = ((spread.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string; cause?: string }>;
    c("run-start refuses a trailing option spread that can replace literal placement before hosted credential minting",
      spread.ok === false && spread.error?.code === "bad-request"
        && spreadDetails.some((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && d.code === "L3048" && String(d.cause).includes("spreads its option bag")), spread.error);
    const spreadPs = await call("run-ps");
    c("the trailing option spread recorded no run",
      spreadPs.ok === true && (spreadPs.data as RunListRowT[]).length === 0, spreadPs.data);

    for (const [kind, source] of [
      ["conditional", CONDITIONAL_OPTIONS_PLACEMENT],
      ["variable", VARIABLE_OPTIONS_PLACEMENT],
      ["function-returned", FUNCTION_OPTIONS_PLACEMENT],
    ] as const) {
      const nonLiteral = await call("run-start", { source, file: `${kind}-options-placement.cotal.js` });
      const nonLiteralDetails = ((nonLiteral.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; code?: string; cause?: string }>;
      c(`run-start refuses a ${kind} option bag before hosted credential minting`,
        nonLiteral.ok === false && nonLiteral.error?.code === "bad-request"
          && nonLiteralDetails.some((d) => d.kind === LANG_PROBLEM_DETAIL_KIND && d.code === "L3048" && String(d.cause).includes("cannot inspect")), nonLiteral.error);
    }
    const nonLiteralPs = await call("run-ps");
    c("the non-literal option bags recorded no runs",
      nonLiteralPs.ok === true && (nonLiteralPs.data as RunListRowT[]).length === 0, nonLiteralPs.data);
  }

  console.log("A1b. a legacy-rail caller holding the same capability is refused run-start by name");
  {
    // The same `run` capability minted WITHOUT an issuance: its rows ride the legacy `ep` rail,
    // which carries no generation, so nothing binds the run to an issued ceiling.
    const legacyId = newIdentity();
    const legacyUid = mintLifecycleUid();
    const legacyCaller: EpCallerT = { owner: DEV_OWNER, actor: legacyId.id, uid: legacyUid };
    const legacyNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, legacyId, "agent", { lifecycleUid: legacyUid, capabilities: ["run"] }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const legacyService = await resolveService(legacyNc, spaceA, "manager", legacyCaller, { deadlineMs: 10_000 });
      const r = (await invokeCommand(legacyNc, spaceA, legacyService, "run-start", { source: PURE, file: "pure.cotal.js" }, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
      const details = ((r.error as { details?: unknown } | undefined)?.details ?? []) as Array<{ kind?: string; actor?: string }>;
      c("run-start on the legacy rail is permission-denied with the unbound-caller-authority detail naming the caller",
        r.ok === false && r.error?.code === "permission-denied" && details.some((d) => d.kind === EP_UNBOUND_CALLER_AUTHORITY && d.actor === legacyId.id), r.error);
      const ps = (await invokeCommand(legacyNc, spaceA, legacyService, "run-ps", undefined, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
      c("nothing was recorded for it, and the legacy rail still serves the reads", ps.ok === true && (ps.data as RunListRowT[]).length === 0, ps.data);
    } finally {
      await legacyNc.drain().catch(() => legacyNc.close());
    }
  }

  console.log("A2. a pure program is started on the manager and runs to completion there");
  let pureId = "";
  {
    const r = await call("run-start", { source: PURE, file: "pure.cotal.js" });
    pureId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    c("run-start answers with a minted run id", r.ok === true && /^run-[0-9a-f]{32}$/.test(pureId), r);
    const first = await status(pureId);
    c("the run's record exists by the time run-start has answered", first?.status !== undefined && first.status.epoch === 1, first);
    // The admission (SPEC 14.8), read leader-served under a one-shot mediator credential: written
    // before the start answered, under the caller's issued generation, its ceiling the evidence's.
    const admNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: { endpoint: "manager", runId: pureId, takeoverId: newTakeoverId(), instanceId: mintLifecycleUid(), epoch: 1 } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const view = await readRunAdmission(await jetstreamManager(admNc), spaceA, "manager", pureId);
      const adm = view.admission;
      c("the run was admitted under the CALLER's issued generation, with issued provenance, before run-start answered",
        adm.caller.owner === DEV_OWNER && adm.caller.actor === id.id && adm.caller.uid === uid && adm.provenance.kind === "issued" && adm.provenance.ref.generation === issued.generation && view.revoked === undefined, adm);
      // The ceiling is the credential's whole native permission set, verbatim; what the run may do
      // in channels is the chat subjects that set admits, and this one admits none.
      c("its channel ceiling is the credential's own: a `capabilities: [run]` agent with no channels can neither post to nor read any channel through the run",
        !issuedPermitsSubject(adm.ceiling.publish, chatSubject(spaceA, DEV_OWNER, id.id, "build")) && !issuedPermitsPattern(adm.ceiling.subscribe, chatSubject(spaceA, "*", "*", "build"))
          && adm.ceiling.publish.allow.mode === "patterns" && adm.ceiling.publish.allow.patterns.length > 0, adm.ceiling);
    } finally {
      await admNc.drain().catch(() => admNc.close());
    }
    const done = await until(async () => { const v = await status(pureId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    // A `log`-only program performs no effect, so its journal is the activation alone.
    c("run-status reports it completed, its journal holding the hosted activation under epoch 1",
      stateOf(done) === "completed" && done!.journal.some((row) => row.kind === "activation" && row.epoch === 1), done);
    const ps = await call("run-ps");
    const row = (ps.data as RunListRowT[] | undefined)?.find((x) => x.runId === pureId);
    c("run-ps lists it on the manager endpoint as completed", row?.endpoint === "manager" && row.state === "completed", ps.data);
    const resumed = await call("run-resume", { runId: pureId });
    const after = await status(pureId);
    c("run-resume of the completed run is failed-precondition, and no new activation is recorded",
      resumed.ok === false && resumed.error?.code === "failed-precondition" && String(resumed.error.message).includes("is already completed")
        && after?.status?.epoch === 1 && after.journal.length === done!.journal.length, { error: resumed.error, status: after?.status });
  }

  console.log("A2b. a wait on a channel outside the ceiling fails, and run-status says why");
  {
    // The same caller holds no channel, so the wait is refused at the effect (SPEC 14.8). The
    // refusal rides the status reply on its step row, through the manager's closed output schema.
    const r = await call("run-start", { source: 'await wait(message(channel("build")), { name: "wait-build" });\n', file: "wait.cotal.js" });
    const waitId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    const failed = await until(async () => { const v = await status(waitId); return stateOf(v) === "failed" ? v : undefined; }, 15_000);
    const settled = failed?.journal.findLast((row) => row.kind === "step" && row.state === "settled");
    c("the failed wait's step row carries the recorded refusal message beside its code",
      settled?.kind === "step" && settled.errorCode === "L4000" && settled.errorMessage?.includes('is not admitted to read channel "build"') === true, failed?.journal);
    // The run's own status records the same cause, and its run-ps row carries it through the
    // manager's closed row schema.
    const listed = ((await call("run-ps", undefined)).data as RunListRowT[] | undefined)?.find((row) => row.runId === waitId);
    c("the failed run's status and its ps row record the cause",
      failed?.status?.failure?.code === "L4000" && failed.status.failure.message.includes('is not admitted to read channel "build"') && listed?.failure?.code === "L4000", { status: failed?.status, listed });
  }

  console.log("A2c. a run's spawns are bounded by what its starter held when the run was admitted");
  {
    // The caller holds `run`, the worker role and its own event plane, and no other channel. Its
    // run hands on only that: `spawn`, which `run` carries, and no other channel or capability
    // (SPEC 14.8).
    writeFileSync(join(wsA, ".cotal", "agents", "wide.md"), `---\nname: wide\nrole: worker\nagent: run-answer-stub\nallowPublish: [secret]\ncapabilities: []\n---\n`);
    const settledRun = async (source: string, file: string): Promise<{ runId: string; v: RunStatusViewT | undefined }> => {
      const r = await call("run-start", { source, file });
      const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
      const v = await until(async () => { const s = await status(runId); return stateOf(s) === "failed" || stateOf(s) === "completed" ? s : undefined; }, 30_000);
      return { runId, v };
    };
    const wide = await settledRun('await spawn("wide");\n', "wide.cotal.js");
    c("a run's spawn of a catalog persona wider than its starter is refused, naming the run and the channel",
      stateOf(wide.v) === "failed" && wide.v?.status?.failure?.message.includes(`more than run ${wide.runId}'s starter held when the run was admitted`) === true
        && wide.v?.status?.failure?.message.includes("allowPublish secret") === true, wide.v?.status);
    // An inline persona names no harness, so the manager's default stands in for the stub's pin.
    process.env.COTAL_DEFAULT_AGENT = "run-answer-stub";
    try {
      const inlineWide = await settledRun('await spawn({ name: "inl-wide", prompt: "You answer.", capabilities: ["admin"] });\n', "inline-wide.cotal.js");
      c("so is an inline persona asking for a capability the starter does not hold",
        stateOf(inlineWide.v) === "failed" && inlineWide.v?.status?.failure?.message.includes("capabilities admin") === true, inlineWide.v?.status);
      const within = await settledRun('const h = await spawn({ name: "inl-ok", prompt: "You answer.", capabilities: ["spawn"] });\nlog("seat", h.agent);\n', "inline-ok.cotal.js");
      c("an inline persona within the starter's ceiling launches and the run completes", stateOf(within.v) === "completed", within.v?.status);
      // Endpoint commands are measured against the same admitted ceiling (SPEC 13.15).
      const epWithin = await settledRun('const h = await spawn({ name: "inl-ep", prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] });\nlog("seat", h.agent);\n', "inline-ep.cotal.js");
      c("an inline persona naming an endpoint command the starter held launches and the run completes", stateOf(epWithin.v) === "completed", epWithin.v?.status);
      const epWide = await settledRun('await spawn({ name: "inl-ep-wide", prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list", "refund"] }] });\n', "inline-ep-wide.cotal.js");
      c("one naming a command the starter did not hold is refused by name",
        stateOf(epWide.v) === "failed" && epWide.v?.status?.failure?.message.includes(`more than run ${epWide.runId}'s starter held when the run was admitted`) === true
          && epWide.v?.status?.failure?.message.includes("endpoints com.example.orders refund") === true, epWide.v?.status);
      // A command the starter gains after admission does not reach the run. The run parks, the
      // starter is issued again on a fresh generation with `refund` as well, and the spawn the run
      // makes once answered is still measured against the admitted ceiling (SPEC 14.8, 13.15).
      const gainRun = await call("run-start", { source: 'await checkpoint("gain", "Gain?");\nawait spawn({ name: "inl-ep-gained", prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list", "refund"] }] });\n', file: "inline-ep-gained.cotal.js" });
      const gainId = (gainRun.data as { runId?: string } | undefined)?.runId ?? "";
      await until(async () => pending(await status(gainId), "Gain?") ? true : undefined, 15_000);
      const wider = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
      const widerCreds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
        mintCreds(auth, id, "agent", { lifecycleUid: uid, capabilities: ["run", "role:worker"], endpointCapabilities: [{ endpoint: "com.example.orders", command: "list" }, { endpoint: "com.example.orders", command: "refund" }], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: id.id })], expiresInSeconds: 3600, issued: wider, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
      const widerNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: widerCreds, tls: false }), maxReconnectAttempts: 0 });
      try {
        const widerService = await resolveService(widerNc, spaceA, "manager", { owner: DEV_OWNER, actor: id.id, uid, generation: wider.generation } as EpCallerT, { deadlineMs: 10_000 });
        const direct = (await invokeCommand(widerNc, spaceA, widerService, "spawn", { name: "ep-gained-direct", events: false, persona: { prompt: "You answer.", endpoints: [{ endpoint: "com.example.orders", commands: ["list", "refund"] }] } }, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
        c("the starter's wider credential may hand refund on in a spawn of its own", direct.ok === true, direct);
        await call("run-answer", { runId: gainId, stepKey: "/checkpoint:gain#0", value: "yes" });
        const gained = await until(async () => { const s = await status(gainId); return stateOf(s) === "failed" || stateOf(s) === "completed" ? s : undefined; }, 30_000);
        c("the parked run's spawn of the same persona is refused by name, as the starter did not hold refund when the run was admitted",
          stateOf(gained) === "failed" && gained?.status?.failure?.message.includes(`more than run ${gainId}'s starter held when the run was admitted`) === true
            && gained.status.failure.message.includes("endpoints com.example.orders refund") === true
            && !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("inl-ep-gained"), gained?.status);
      } finally {
        await widerNc.drain().catch(() => widerNc.close());
      }
      // A run revoked while it is parked starts no helper: a spawn its driver makes afterwards is
      // refused before anything is minted (SPEC 14.8). The spawn enters the manager with the
      // driver's caller, as the served spawn above hands it in.
      const parked = await call("run-start", { source: CHECKPOINT, file: "revoked-spawn.cotal.js" });
      const parkedId = (parked.data as { runId?: string } | undefined)?.runId ?? "";
      await until(async () => pending(await status(parkedId), "Ship it?") ? true : undefined, 15_000);
      await (mgr as unknown as { runHosting: { revoke(runId: string, by: string, reason: string): Promise<unknown> } }).runHosting.revoke(parkedId, "operator", "withdrawn mid-run");
      const driver = runDriverCaller(parkedId);
      const revokedSpawn = await mgr!.startAgent({ name: "inl-revoked", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false },
        principalKey(driver.owner, driver.actor).key, undefined, driver);
      const seats = (mgr as unknown as { agents: Map<string, unknown> }).agents;
      c("a spawn after its run was revoked is refused naming the revocation, and no helper starts",
        revokedSpawn.ok === false && String(revokedSpawn.error).includes("was revoked by operator (withdrawn mid-run)") && !seats.has("inl-revoked"), revokedSpawn);
      // A spawn the run places on another manager carries the run's id there, and that manager bounds
      // the helper by the run's admission, as the hosting manager does (SPEC 14.8). The placed manager
      // has its own workspace, so its own instance id.
      const wsP = mkdtempSync(join(tmpdir(), "cotal-runhost-wsP-"));
      scratch.push(wsP);
      mkdirSync(join(wsP, ".cotal", "agents"), { recursive: true });
      saveSpaceAuth(authDir(wsP), auth);
      const mgrP = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsP });
      await mgrP.start();
      try {
        const placedOn = (mgrP as unknown as { managerInstanceId: string }).managerInstanceId;
        const placement = `{ placement: { endpoint: "manager", instanceId: "${placedOn}" } }`;
        const seatsP = (mgrP as unknown as { agents: Map<string, unknown> }).agents;
        // Both managers now serve the class queue, and a run the placed manager took itself would make
        // its spawn a hosted one. So these runs start on the run's host by instance, from a caller that
        // holds what the main caller holds plus those commands on that one instance.
        const hostOn = (mgr as unknown as { managerInstanceId: string }).managerInstanceId;
        const pinId = newIdentity(), pinUid = mintLifecycleUid();
        const pinIssued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
        const pinCaller: EpCallerT = { owner: DEV_OWNER, actor: pinId.id, uid: pinUid, generation: pinIssued.generation } as EpCallerT;
        const pinCreds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
          mintCreds(auth, pinId, "agent", { lifecycleUid: pinUid, capabilities: ["run", "role:worker"], allowPublish: [eventChannel({ owner: DEV_OWNER, actor: pinId.id })],
            endpointCapabilities: instanceOnlyManagerCapabilities([{ endpoint: "manager", command: "describe" }, ...runCallerCapabilities(DEV_OWNER)], hostOn),
            expiresInSeconds: 3600, issued: pinIssued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
        const pinNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: pinCreds, tls: false }), maxReconnectAttempts: 0 });
        const hostService = await resolveService(pinNc, spaceA, "manager", pinCaller, { deadlineMs: 10_000, instanceId: hostOn });
        const callHost = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
          (await invokeCommand(pinNc, spaceA, hostService, command, args, {
            deadlineMs: 30_000, currentEpoch: async () => 0,
            ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
          })).reply;
        const statusHost = async (runId: string): Promise<RunStatusViewT | undefined> => {
          const r = await callHost("run-status", { runId });
          return r.ok ? r.data as RunStatusViewT : undefined;
        };
        // The run parks after the spawn, so the seat can be seen on the manager it was placed on.
        const placedRun = await callHost("run-start", {
          source: `const h = await spawn({ name: "pl-ok", prompt: "You answer.", capabilities: ["spawn"] }, ${placement});\nawait checkpoint("placed", "Placed?");\nlog("seat", h.agent);\n`,
          file: "placed-ok.cotal.js",
        });
        const placedId = (placedRun.data as { runId?: string } | undefined)?.runId ?? "";
        const parkedPlaced = await until(async () => { const s = await statusHost(placedId); return pending(s, "Placed?") ?? (stateOf(s) === "failed" ? s : undefined); }, 30_000);
        c("a spawn the run places on another manager, within the starter's ceiling, runs on that manager and not on the run's host",
          seatsP.has("pl-ok") && !seats.has("pl-ok"), { placed: [...seatsP.keys()], host: [...seats.keys()], parked: parkedPlaced });
        await callHost("run-answer", { runId: placedId, stepKey: "/checkpoint:placed#0", value: "yes" });
        const placedDone = await until(async () => { const s = await statusHost(placedId); return stateOf(s) === "completed" || stateOf(s) === "failed" ? s : undefined; }, 30_000);
        c("and the run completes", stateOf(placedDone) === "completed", placedDone?.status);
        const wideRun = await callHost("run-start", { source: `await spawn({ name: "pl-wide", prompt: "You answer.", capabilities: ["admin"] }, ${placement});\n`, file: "placed-wide.cotal.js" });
        const wideId = (wideRun.data as { runId?: string } | undefined)?.runId ?? "";
        const placedWide = { runId: wideId, v: await until(async () => { const s = await statusHost(wideId); return stateOf(s) === "failed" || stateOf(s) === "completed" ? s : undefined; }, 30_000) };
        c("the placed manager refuses a grant the starter did not hold when the run was admitted, naming the run",
          stateOf(placedWide.v) === "failed" && placedWide.v?.status?.failure?.message.includes(`more than run ${placedWide.runId}'s starter held when the run was admitted`) === true
            && placedWide.v?.status?.failure?.message.includes("capabilities admin") === true, placedWide.v?.status);
        await pinNc.drain().catch(() => pinNc.close());
        const placedRevoked = await mgrP.startAgent({ name: "pl-revoked", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: parkedId },
          principalKey(driver.owner, driver.actor).key, undefined, driver);
        c("the placed manager reads the run's revocation marker and refuses a revoked run's spawn, and no helper starts",
          placedRevoked.ok === false && String(placedRevoked.error).includes("was revoked by operator (withdrawn mid-run)") && !seatsP.has("pl-revoked"), placedRevoked);
        const forged = await mgrP.startAgent({ name: "pl-forged", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: placedId },
          principalKey(caller.owner, caller.actor).key, undefined, caller);
        c("a spawn naming a run its caller does not drive is refused, and no helper starts",
          forged.ok === false && String(forged.error).includes(`names run ${placedId}, but its caller is not that run's driver`) && !seatsP.has("pl-forged"), forged);
        const ghostId = "run-0123456789abcdef0123456789abcdef";
        const ghost = runDriverCaller(ghostId);
        const unknown = await mgrP.startAgent({ name: "pl-ghost", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: ghostId },
          principalKey(ghost.owner, ghost.actor).key, undefined, ghost);
        c("a spawn naming a run with no admission is refused, and no helper starts",
          unknown.ok === false && String(unknown.error).includes(`run ${ghostId}'s admission and revocation marker could not be read`) && !seatsP.has("pl-ghost"), unknown);
        const mismatched = await mgr!.startAgent({ name: "inl-mismatch", agent: "run-answer-stub", persona: { prompt: "You answer." }, events: false, runId: placedId },
          principalKey(driver.owner, driver.actor).key, undefined, driver);
        c("the run's host refuses a spawn whose driver names another run, and no helper starts",
          mismatched.ok === false && String(mismatched.error).includes(`names run ${placedId}, but its caller drives run ${parkedId}`) && !seats.has("inl-mismatch"), mismatched);
      } finally {
        await mgrP.stop({ withAgents: true });
      }
    } finally {
      delete process.env.COTAL_DEFAULT_AGENT;
    }
    // A starter holding the admin set is exempt, as its own spawns are, and the admission says so.
    const adminId = newIdentity();
    const adminUid = mintLifecycleUid();
    const adminIssued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
    const adminCaller = { owner: DEV_OWNER, actor: adminId.id, uid: adminUid, generation: adminIssued.generation } as EpCallerT;
    const adminCreds = await withIssuerSession({ servers: brokerA.servers, space: spaceA, auth, tls: false }, (s) =>
      mintCreds(auth, adminId, "agent", { lifecycleUid: adminUid, capabilities: ["run", "admin"], expiresInSeconds: 3600, issued: adminIssued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] } }));
    const adminNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: adminCreds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const adminService = await resolveService(adminNc, spaceA, "manager", adminCaller, { deadlineMs: 10_000 });
      const adminCall = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
        (await invokeCommand(adminNc, spaceA, adminService, command, args, { deadlineMs: 30_000, currentEpoch: async () => 0 })).reply;
      const started = await adminCall("run-start", { source: 'const h = await spawn("wide");\nlog("seat", h.agent);\n', file: "admin-wide.cotal.js" });
      const adminRun = (started.data as { runId?: string } | undefined)?.runId ?? "";
      const done = await until(async () => {
        const r = await adminCall("run-status", { runId: adminRun });
        const v = r.ok ? r.data as RunStatusViewT : undefined;
        return stateOf(v) === "failed" || stateOf(v) === "completed" ? v : undefined;
      }, 30_000);
      c("a run started by a caller holding admin spawns the wider persona", stateOf(done) === "completed", done?.status);
      const readAdmission = async (runId: string) => {
        const admNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: { endpoint: "manager", runId, takeoverId: newTakeoverId(), instanceId: mintLifecycleUid(), epoch: 1 } }), tls: false }), maxReconnectAttempts: 0 });
        try { return (await readRunAdmission(await jetstreamManager(admNc), spaceA, "manager", runId)).admission; } finally { await admNc.close(); }
      };
      const exemptAdmission = await readAdmission(adminRun);
      const boundedAdmission = await readAdmission(wide.runId);
      c("its admission records the exemption, and the bounded starter's does not",
        exemptAdmission.spawnExempt === true && boundedAdmission.spawnExempt === undefined, { exempt: exemptAdmission.spawnExempt, bounded: boundedAdmission.spawnExempt });
    } finally {
      await adminNc.close();
    }
  }

  console.log("A3. a checkpoint parks the hosted run; run-answer resolves it from the outside");
  let cpId = "";
  {
    const r = await call("run-start", { source: CHECKPOINT, file: "cp.cotal.js" });
    cpId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    c("the checkpoint program starts", r.ok === true && cpId !== "", r);
    const parked = await until(async () => { const v = await status(cpId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    c("run-status shows the open pause and what it asks", pending(parked, "Ship it?")?.step === "/checkpoint:approve#0", parked?.journal);
    const shown = await execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", "show", cpId, "--space", spaceA],
      { cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" } });
    c("run show lists the checkpoint under Needs an answer without a resume",
      /Needs an answer[\s\S]*\/checkpoint:approve#0 +Ship it\?/.test(shown.stdout), shown.stdout);
    const busy = await call("run-resume", { runId: cpId });
    c("run-resume of a run this manager is driving is a conflict",
      busy.ok === false && busy.error?.code === "conflict" && busy.error.message === `run ${cpId} is being driven by this manager already`, busy.error);
    const wrong = await call("run-answer", { runId: cpId, stepKey: "/checkpoint:nope#0" });
    c("run-answer at a key with no open pause is not-found", wrong.ok === false && wrong.error?.code === "not-found", wrong.error);
    const named = await call("run-answer", { runId: cpId, stepKey: "/checkpoint:approve#0", value: "yes", by: "someone-else" }).then((r) => r, (e: unknown) => ({ ok: false as const, error: { code: (e as { code?: string }).code, message: String((e as Error).message) } }));
    c("a request that names its own answerer is refused at the contract: `by` is not an input", named.ok === false && named.error?.code === "bad-request", named.error);
    const answered = await call("run-answer", { runId: cpId, stepKey: "/checkpoint:approve#0", value: "yes" });
    const data = answered.data as { token?: string; answerId?: string; settle?: { kind?: string } } | undefined;
    c("run-answer resolves the open checkpoint and reports the settle", answered.ok === true && typeof data?.answerId === "string" && data.settle !== undefined, answered);
    // The answer record, read under a one-shot run-operator READ credential: the form a served read
    // rides, which holds no write row at all and is enough to point-read the records store.
    const readNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId: cpId, takeoverId: newTakeoverId() } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const record = data?.token !== undefined && data.answerId !== undefined ? await readCheckpointAnswer(await openRecordsBucket(readNc, spaceA), "manager", data.token, data.answerId) : undefined;
      c("the answer is recorded under the CALLER as the manager knows them (an unmanaged credential: its principal), never a name the request chose",
        record?.by === principalKey(DEV_OWNER, id.id).key, record);
    } finally {
      await readNc.drain().catch(() => readNc.close());
    }
    // The ANSWERING form the manager minted for that write, re-minted here for the same pause and
    // pointed at a different one: the broker, not the resolver, is what refuses the foreign token.
    const pinnedNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", takeoverId: newTakeoverId(), answers: { token: data?.token ?? "" } } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const foreign = await recordCheckpointAnswer(await openRecordsBucket(pinnedNc, spaceA), "manager", { v: 1, token: "x".repeat(43), answerId: "y".repeat(43), by: "nobody", at: Date.now() })
        .then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : String((e as Error).message).slice(0, 120)));
      c("an answering credential is minted for THAT pause alone: filing an answer on any other token is refused by the broker", foreign === "denied", foreign);
    } finally {
      await pinnedNc.drain().catch(() => pinnedNc.close());
    }
    const done = await until(async () => { const v = await status(cpId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("and the hosted run completes", stateOf(done) === "completed", done?.status);
  }

  {
    console.log("A3b. a baseline seat answers only the ask relayed to its own incarnation");
    const r = await call("run-start", { source: ASK_TWO, file: "ask-two.cotal.js" });
    const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    c("the hosted ask program starts", r.ok === true && runId !== "", r);
    const parked = await until(async () => {
      const v = await status(runId);
      return pendingStep(v, "/ask:size#0") ? v : undefined;
    }, 30_000);
    c("the ask parks after both baseline seats are spawned", pendingStep(parked, "/ask:size#0") !== undefined, parked?.journal);
    const managed = mgr as unknown as { agents: Map<string, { id: string; lifecycleUid: string; issued?: { generation: string; acceptedToken: string }; handle: { pid?: number } }> };
    for (const name of ["asked", "other"]) {
      const pid = managed.agents.get(name)?.handle.pid;
      if (pid !== undefined) ownedSeats.push(recordOwnedSeat(name, pid));
    }
    const seatCall = async (name: string, command: string, args?: Record<string, unknown>, self = true) => {
      const a = managed.agents.get(name)!;
      const creds = readFileSync(agentLifecycleSecretFilePaths(wsA, spaceA, name, a.lifecycleUid).creds, "utf8");
      const caller = { owner: DEV_OWNER, actor: a.id, uid: a.lifecycleUid, ...(a.issued ? { generation: a.issued.generation } : {}) } as EpCallerT;
      const seatNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
      try {
        const seatService = await resolveService(seatNc, spaceA, "manager", caller, { deadlineMs: 10_000 });
        return (await invokeCommand(seatNc, spaceA, seatService, command, args, {
          ...(self ? { target: { mode: "self" as const } } : {}), deadlineMs: 30_000, currentEpoch: async () => seatService.responder.epoch,
        })).reply;
      } catch (e) {
        return { ok: false as const, error: { code: (e as { code?: string }).code, message: String((e as Error).message) } };
      } finally { await seatNc.drain().catch(() => seatNc.close()); }
    };
    const startDenied = await seatCall("asked", "run-start", { source: PURE, file: "forbidden.cotal.js" }, false);
    c("the same baseline seat is still refused run-start by the broker", startDenied.ok === false && /REFUSED BY THE BROKER/.test(String(startDenied.error?.message)), startDenied.error);
    const other = await seatCall("other", "run-answer", { runId, stepKey: "/ask:size#0", value: { estimate: 3 } });
    c("a different baseline seat is refused the ask addressed to asked", other.ok === false && other.error?.code === "permission-denied" && String(other.error.message).includes("none is pending"), other.error);
    const cp = await call("run-start", { source: CHECKPOINT, file: "seat-forbidden-cp.cotal.js" });
    const cpRun = (cp.data as { runId?: string } | undefined)?.runId ?? "";
    await until(async () => { const v = await status(cpRun); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    const unrelated = await seatCall("asked", "run-answer", { runId: cpRun, stepKey: "/checkpoint:approve#0", value: "no" });
    c("a baseline seat is refused an unrelayed checkpoint on another run", unrelated.ok === false && unrelated.error?.code === "permission-denied" && String(unrelated.error.message).includes("is not that pause"), unrelated.error);
    const asked = managed.agents.get("asked")!;
    const askedCredsPath = agentLifecycleSecretFilePaths(wsA, spaceA, "asked", asked.lifecycleUid).creds;
    const askedCreds = readFileSync(askedCredsPath, "utf8");
    const seat = new MeshAgent({
      space: spaceA, servers: brokerA.servers, name: "asked", id: asked.id, lifecycleUid: asked.lifecycleUid,
      acceptedToken: asked.issued?.acceptedToken, creds: askedCreds, subscribe: [], allowSubscribe: [],
      allowPublish: [], capabilities: [], kind: "agent", tls: false,
    });
    let renderedForm: { ok: true; token: string; answerId: string } | { ok: false; error: string } = { ok: false, error: "the seat rendered no pending ask" };
    try {
      await seat.start();
      await (seat as unknown as { pollTurns(): Promise<void> }).pollTurns();
      const surfaced = await until(async () => seat.peekPendingTurns(), 10_000);
      // The turn renders the native tool route (#5144). A seat that shells out answers the run and step
      // that route names with `cotal run answer`, which must act as this seat.
      const route = surfaced?.text.split("\n").find((s) => s.startsWith("Answer through your native Cotal tools:"))
        ?.match(/command="run-answer", self=true and args=(\{.*\})\.$/)?.[1];
      const routed = route === undefined ? undefined : JSON.parse(route.replace("<json record>", "null")) as { runId?: unknown; stepKey?: unknown };
      if (surfaced !== undefined && routed === undefined) renderedForm = { ok: false, error: "the seat's pending ask renders no native run-answer route" };
      if (typeof routed?.runId === "string" && typeof routed.stepKey === "string") {
        // `--json` so the receipt is the CLI's result envelope.
        renderedForm = await execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", "answer", routed.runId, routed.stepKey, "--value", '{"estimate":4}', "--json"], {
          cwd: wsA,
          env: {
            ...process.env,
            COTAL_HOME: home,
            COTAL_SKIP_CONNECTOR_SEED: "1",
            COTAL_NAME: "asked",
            COTAL_ID: asked.id,
            COTAL_LIFECYCLE_UID: asked.lifecycleUid,
            COTAL_ACCEPTED_TOKEN: asked.issued?.acceptedToken ?? "",
          },
        }).then(({ stdout }) => {
          const out = JSON.parse(stdout) as { command?: unknown; outcome?: unknown; target?: { run?: unknown }; result?: { kind?: unknown; action?: unknown; result?: { token?: unknown; answerId?: unknown }; answer?: { step?: unknown; value?: { estimate?: unknown }; valueGiven?: unknown } } };
          const reply = out.result?.result;
          const echoed = out.result?.answer;
          // The manager's answer does not repeat the run id, so the receipt names the run the command
          // did, and echoes the step and the value it filed.
          return out.command === "run" && out.outcome === "ok" && out.target?.run === runId && out.result?.kind === "run-receipt" && out.result.action === "answer"
            && typeof reply?.token === "string" && typeof reply.answerId === "string"
            && echoed?.step === "/ask:size#0" && echoed.valueGiven === true && echoed.value?.estimate === 4
            ? { ok: true as const, token: reply.token, answerId: reply.answerId }
            : { ok: false as const, error: `the CLI returned no answer coordinate: ${stdout}` };
        }, (e: unknown) => ({ ok: false as const, error: String((e as Error).message) }));
      }
    } finally {
      await seat.stop();
    }
    let recordedBy: string | undefined;
    if (renderedForm.ok) {
      const readNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId, takeoverId: newTakeoverId() } }), tls: false }), maxReconnectAttempts: 0 });
      try {
        recordedBy = (await readCheckpointAnswer(await openRecordsBucket(readNc, spaceA), "manager", renderedForm.token, renderedForm.answerId))?.by;
      } finally { await readNc.drain().catch(() => readNc.close()); }
    }
    c("the addressed baseline seat's `cotal run answer` for the run and step its turn names, with --json, is accepted through the shipped CLI path as asked", renderedForm.ok && recordedBy === "asked", { renderedForm, recordedBy });
    const answered = await until(async () => {
      const v = await status(runId);
      return v?.journal.some((row) => row.kind === "step" && row.step === "/ask:size#0" && row.state === "settled") ? v : undefined;
    }, 15_000);
    c("the addressed baseline seat answers through self-targeted run-answer", answered?.journal.some((row) => row.kind === "step" && row.step === "/ask:size#0" && row.state !== "pending") === true, answered?.journal);
    await call("run-answer", { runId: cpRun, stepKey: "/checkpoint:approve#0", value: "cleanup" });
    const done = await until(async () => { const v = await status(runId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("the ask settles on the checkpoint plane and the hosted run completes", stateOf(done) === "completed", done?.status);
  }

  console.log("A4. resume refusals name the fact");
  {
    const missing = await call("run-resume", { runId: "run-" + "0".repeat(32) });
    c("run-resume of a run that was never started is not-found", missing.ok === false && missing.error?.code === "not-found", missing.error);
  }

  /** The instance id of the manager in `wsA`, which a restart keeps. */
  const instanceA = (mgr as unknown as { managerInstanceId: string }).managerInstanceId;
  console.log("A5. a manager restart takes a parked run back from its journal");
  let callB: (command: string, args?: Record<string, unknown>) => Promise<ReplyT> = call;
  const statusB = async (id2: string): Promise<RunStatusViewT | undefined> => {
    const x = await callB("run-status", { runId: id2 });
    return x.ok ? x.data as RunStatusViewT : undefined;
  };
  {
    const r = await call("run-start", { source: CHECKPOINT, file: "cp2.cotal.js" });
    const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    const parked = await until(async () => { const v = await status(runId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    c("a second checkpoint program parks under epoch 1", parked?.status?.epoch === 1 && stateOf(parked) === "running", parked?.status);
    // The default pty runtime runs seats in this process and cannot hand them to a successor, so a
    // sparing stop is refused. The restart takes the predecessor's seats down with it.
    await mgr.stop({ withAgents: true });
    mgr = undefined;
    const interruptedTakeover = newTakeoverId();
    const interruptedNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId, takeoverId: interruptedTakeover, instanceId: mintLifecycleUid(), epoch: 2 } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      await activateRun(jetstream(interruptedNc), await jetstreamManager(interruptedNc), { space: spaceA, runId, holder: `stopped.${interruptedTakeover}`, epoch: 2, fencingToken: 2, takeoverId: interruptedTakeover, at: Date.now(), expect: "existing" });
    } finally { await interruptedNc.close(); }
    const leftBehind = await awaitSeatsExited(ownedSeats, 5_000);
    c("the stopped predecessor took its own seat processes down with it",
      ownedSeats.length === 2 && ownedSeats.every((s) => s.token !== undefined)
        && leftBehind.running.length === 0 && leftBehind.unverifiable.length === 0,
      { seats: ownedSeats.map((s) => ({ name: s.name, identity: s.token !== undefined })), leftBehind });
    // A restart more than one delivery-lease TTL after the daemon came up is the ordinary case on a
    // real mesh. The successor challenges the daemon before it remints, and only the lease holder
    // may answer, so the daemon must still hold its lease then. Reaching this point takes about one
    // TTL, so wait past it rather than let the host's load decide which case runs.
    await wait(Math.max(0, deliveryBootAt + LEASE_TTL_MS + LEASE_TTL_MS / 4 - Date.now()));
    const leaseRow = await delivery!.ep.readDeliveryLeaseEntry(0).catch(() => undefined);
    c("more than one delivery-lease TTL after it came up, the delivery daemon still holds its lease",
      Date.now() - deliveryBootAt > LEASE_TTL_MS && leaseRow !== undefined && delivery!.ep.ownsDeliveryLease(leaseRow.info),
      { sinceBootMs: Date.now() - deliveryBootAt, rowPresent: leaseRow !== undefined });
    const t0 = Date.now();
    const relay = successorRelay = await holdRunScan(brokerA.servers, spaceA);
    mgrB = new Manager({ space: spaceA, servers: relay.servers, runtime: "pty", workspaceRoot: wsA });
    // The hosted command emits manager-ready when this promise returns.
    const ready = mgrB.start().then(() => performance.now());
    void ready.catch(() => {});
    try {
      const scan = await within(relay.held, 15_000, "boot inventory read did not reach the relay");
      const readyWhileHeld = await Promise.race([ready, wait(1_000).then(() => undefined)]);
      const serviceB = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
      callB = async (command: string, args?: Record<string, unknown>): Promise<ReplyT> =>
        (await invokeCommand(nc!, spaceA, serviceB, command, args, {
          deadlineMs: 30_000, currentEpoch: async () => serviceB.responder.epoch,
          ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
        })).reply;
      const early = await callB("run-start", { source: PURE });
      const earlyResume = await callB("run-resume", { runId });
      const releasedAt = performance.now();
      relay.release();
      const readyAt = await ready;
      console.log(`  scan held ${Math.round(releasedAt - scan.at)}ms; start returned ${Math.round(readyAt - scan.at)}ms after inventory reached relay (${Math.round(readyAt - releasedAt)}ms from release)`);
      c("Manager.start returns while the predecessor scan is still held", readyWhileHeld !== undefined && readyAt < releasedAt);
      c("run-start and run-resume are refused at the boot gate while the scan is held",
        [early, earlyResume].every((reply) => !reply.ok && reply.error?.code === "unavailable" && reply.error.message.includes("still taking back")), { early, earlyResume });
    } finally { relay.release(); }
    await waitForRunGate(callB);
    const taken = await until(async () => { const v = await statusB(runId); return v?.status?.epoch === 3 ? v : undefined; }, 15_000);
    c("the successor takes the parked run back beyond an unnoted activation: epoch 3, the pause still open",
      taken?.status?.epoch === 3 && stateOf(taken) === "running" && pending(taken, "Ship it?") !== undefined, { status: taken?.status, ms: Date.now() - t0 });
    const busy = await callB("run-resume", { runId });
    c("and holds it: a resume is a conflict on the successor too", busy.ok === false && busy.error?.code === "conflict", busy.error);
    const fresh = await callB("run-start", { source: PURE });
    c("run-start is accepted after reconcile returns", fresh.ok === true, fresh);
    const activations = (taken?.journal ?? []).filter((row): row is Extract<RunJournalRowT, { kind: "activation" }> => row.kind === "activation");
    const holders = activations.map((row) => row.holder);
    c("each attempt activated under ITS OWN holder id (the manager's id plus the takeover id), so no two attempts share the tuple the barrier admits as one process",
      activations.length === 3 && new Set(holders).size === 3 && holders.every((h) => /\.[0-9a-f]{16}$/.test(h)), holders);
    const answered = await callB("run-answer", { runId, stepKey: "/checkpoint:approve#0", value: "go" });
    c("the answer lands on the taken-back run", answered.ok === true, answered);
    const done = await until(async () => { const v = await statusB(runId); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("and it completes under the successor", stateOf(done) === "completed" && done?.status?.epoch === 3, done?.status);
    const ps = await callB("run-ps");
    c("run-ps on the successor shows all three runs completed",
      ps.ok === true && [pureId, cpId, runId].every((x) => (ps.data as RunListRowT[]).find((row) => row.runId === x)?.state === "completed"), ps.data);
  }
  console.log("A5a. a fresh batched scan takes back inherited runs after a dropped connection");
  {
    await seedCompletedHistory();
    const startPaused = async (file: string) => {
      const r = await callB("run-start", { source: CHECKPOINT, file });
      const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
      const view = await until(async () => { const v = await statusB(runId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
      if (view?.status?.epoch !== 1 || stateOf(view) !== "running") throw new Error(`checkpoint did not park: ${JSON.stringify(r)}`);
      return runId;
    };
    const runId = await startPaused("retry.cotal.js");
    const revokedId = await startPaused("revoked-on-retry.cotal.js");
    await mgrB.stop({ withAgents: true });
    mgrB = undefined;
    await successorRelay?.close();
    successorRelay = undefined;
    const stopRelay = await holdRunScan(brokerA.servers, spaceA);
    try {
      const stoppingManager = mgrB = new Manager({ space: spaceA, servers: stopRelay.servers, runtime: "pty", workspaceRoot: wsA });
      const ready = stoppingManager.start();
      void ready.catch(() => {});
      const { closed } = await within(stopRelay.held, 15_000, "stop fixture did not reach the inventory read");
      await within(ready, 3_000, "Manager readiness was held up by the stop fixture's inventory read");
      const reader = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({
        creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId, takeoverId: newTakeoverId() } }), tls: false,
      }), maxReconnectAttempts: 0 });
      const stoppingAt = performance.now();
      try {
        const stopped = stoppingManager.stop({ withAgents: true });
        await within(Promise.all([closed, stopped]), 4_000, "Manager stop did not close the held inventory connection");
        console.log(`  stopped with inventory withheld in ${Math.round(performance.now() - stoppingAt)}ms`);
        const record = await readRunRecord(await openRecordsBucket(reader, spaceA), "manager", runId);
        c("stop closes the held scan and returns without taking back a run", record?.status?.value.epoch === 1 && record.status.value.state === "running", record?.status);
      } finally { await reader.close(); }
      mgrB = undefined;
    } finally { await stopRelay.close(); }
    const logs: string[] = [];
    const sockets = new Set<Socket>();
    let droppedJwt: string | undefined;
    let retryJwt: string | undefined;
    let heldScan: (() => void) | undefined;
    let batches = 0;
    let pointReads = 0;
    let refusals: Map<string, number> | undefined;
    const port = Number(new URL(brokerA.servers).port);
    const relay = createServer((client) => {
      const upstream = connectSocket(port, "127.0.0.1");
      let tail = "";
      let jwt: string | undefined;
      let refused = false;
      for (const s of [client, upstream]) {
        sockets.add(s);
        s.on("error", () => s.destroy());
        s.on("close", () => { sockets.delete(s); client.destroy(); upstream.destroy(); });
      }
      upstream.pipe(client);
      client.on("data", (bytes: Buffer) => {
        const data = tail + bytes.toString("latin1");
        jwt ??= /(?:^|\r\n)CONNECT [^\r\n]*"jwt":"([^"]+)"/.exec(data)?.[1];
        tail = data.slice(jwt ? -512 : -16_384);
        if (refused) return;
        if (refusals !== undefined) {
          if (jwt === undefined) return;
          refused = true;
          refusals.set(jwt, (refusals.get(jwt) ?? 0) + 1);
          upstream.unpipe(client);
          client.end("-ERR 'Authorization Violation'\r\n");
          return;
        }
        if (droppedJwt !== undefined && jwt === droppedJwt) {
          // The client can redial despite its zero-attempt setting. Refuse that same connection
          // promptly so its in-flight scan rejects as closed rather than waiting for a timeout.
          upstream.unpipe(client);
          client.end("-ERR 'Authorization Violation'\r\n");
          return;
        }
        if (heldScan === undefined && jwt !== undefined && /(?:H?PUB) \$JS\.API\.DIRECT\.GET\.KV_cotal_records_/.test(data)) {
          if (droppedJwt === undefined) {
            droppedJwt = jwt;
            client.resetAndDestroy();
            return;
          }
          // Hold the retry's first inventory read until the gate and unchanged run are observed.
          retryJwt = jwt;
          batches++;
          client.pause();
          heldScan = () => { upstream.write(bytes); client.resume(); };
          return;
        }
        if (retryJwt !== undefined && jwt === retryJwt) {
          const chunk = bytes.toString("latin1");
          batches += (chunk.match(/(?:H?PUB) \$JS\.API\.DIRECT\.GET\.KV_cotal_records_/g) ?? []).length;
          pointReads += (chunk.match(/(?:H?PUB) \$JS\.API\.STREAM\.MSG\.GET\./g) ?? []).length;
        }
        upstream.write(bytes);
      });
    });
    let hosting: InstanceType<typeof RunHosting> | undefined;
    try {
      await new Promise<void>((ready, reject) => { relay.once("error", reject); relay.listen(0, "127.0.0.1", ready); });
      const address = relay.address();
      if (!address || typeof address === "string") throw new Error("relay has no TCP address");
      const successor = hosting = new RunHosting({
        space: spaceA, servers: `nats://127.0.0.1:${address.port}`, endpoint: "manager", instanceId: instanceA, liveManagers: async () => [],
        holder: { id: principalKey(DEV_OWNER, newIdentity().id).key, lifecycleUid: mintLifecycleUid() }, auth, log: (line) => void logs.push(line),
      });
      await successor.revoke(revokedId, "operator", "withdrawn before takeover");
      await successor.reconcile();
      c("the initial reconcile loses its inventory connection", droppedJwt !== undefined && logs.some((line) => line.includes("boot reconcile failed: connection closed")), logs);
      const releaseScan = await until(async () => heldScan, 5_000);
      const parked = await successor.status({ runId });
      const missing = await successor.resume({ runId: `run-${"0".repeat(32)}` }).then(() => undefined, (e: unknown) => e as { code?: string });
      c("the run gate is open and the inherited run is still parked before retry completes", missing?.code === "not-found" && parked.status?.epoch === 1 && pending(parked, "Ship it?") !== undefined, { missing, status: parked.status });
      releaseScan?.();
      const recovered = releaseScan && await until(async () => { const v = await successor.status({ runId }); return v.status?.epoch === 2 ? v : undefined; }, 10_000);
      c("a fresh scan takes back the admitted run once without another reconcile call",
        recovered?.status?.epoch === 2 && pending(recovered, "Ship it?") !== undefined && recovered.journal.filter((r) => r.kind === "activation").length === 2, { status: recovered?.status, logs });
      c("the retry reads multiple batches without point reads for completed runs", batches > 1 && pointReads < 20, { batches, pointReads });
      const revoked = await successor.status({ runId: revokedId });
      c("the retry still leaves the revoked run parked", revoked.status?.epoch === 1 && revoked.revoked?.by === "operator"
        && revoked.journal.filter((r) => r.kind === "activation").length === 1, { status: revoked.status, logs });
      // Clean up the inherited run after the assertions, even on the pre-fix build.
      if (!recovered) await successor.resume({ runId });
      // The run's two connections stand for as long as it does, and a broker can refuse a valid sign-in
      // while it comes up. Two refusals in a row are where the client gives a connection up.
      refusals = new Map();
      const seen = refusals;
      for (const socket of sockets) socket.destroy();
      const refused = await until(async () => [...seen.values()].filter((n) => n >= 2).length >= 2 || undefined, 20_000);
      refusals = undefined;
      await successor.answer({ runId, stepKey: "/checkpoint:approve#0", value: "go" }, "operator");
      const ended = await until(async () => { const v = await successor.status({ runId }); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
      c("a run goes on in the same attempt after both of its connections were refused twice in a row", refused === true && ended !== undefined && ended.status?.epoch === recovered?.status?.epoch,
        { refused: [...seen.values()], status: (await successor.status({ runId })).status, logs });
    } finally {
      await hosting?.stop();
      for (const socket of sockets) socket.destroy();
      if (relay.listening) await new Promise<void>((done) => relay.close(() => done()));
    }
    mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
    await mgrB.start();
    const serviceB = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
    callB = async (command, args) => (await invokeCommand(nc!, spaceA, serviceB, command, args, {
      deadlineMs: 30_000, currentEpoch: async () => serviceB.responder.epoch,
      ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}),
    })).reply;
    await waitForRunGate(callB);
  }
  console.log("A6. the boot gate: no start or resume is served until the reconcile has taken back the predecessor's runs");
  {
    // A third checkpoint program parked under the successor, then the successor stopped: the run
    // is recorded running and is exactly what the next incarnation's reconcile takes back.
    const r = await callB("run-start", { source: CHECKPOINT, file: "cp3.cotal.js" });
    const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
    const parked = await until(async () => { const v = await statusB(runId); return pending(v, "Ship it?") ? v : undefined; }, 15_000);
    c("a third checkpoint program parks under the successor", parked !== undefined && stateOf(parked) === "running", parked?.status);
    await mgrB.stop({ withAgents: true });
    mgrB = undefined;
    // The host on its own, as the manager composes it, so the window between "serving" and
    // "reconciled" is held open by hand rather than raced. Its log is kept: a program's log lines go
    // nowhere else.
    const hostLog: string[] = [];
    const hosting = new RunHosting({
      space: spaceA, servers: brokerA.servers, endpoint: "manager", instanceId: instanceA, liveManagers: async () => [],
      holder: { id: principalKey(DEV_OWNER, newIdentity().id).key, lifecycleUid: mintLifecycleUid() }, auth, log: (line: string) => void hostLog.push(line),
    });
    const code = (e: unknown) => (e as { code?: string })?.code;
    // A refusal at the admission cap gives the slot back. The parked run is the subject while no host
    // drives it: a resume claims its slot and reads its record before any drive, which is exactly
    // where the cap refuses. A finished run is refused before that, so a second host stands in now,
    // marked reconciled by hand so it takes nothing back and capped by hand, and nothing is driven.
    const capped = new RunHosting({
      space: spaceA, servers: brokerA.servers, endpoint: "manager", instanceId: mintLifecycleUid(),
      holder: { id: principalKey(DEV_OWNER, newIdentity().id).key, lifecycleUid: mintLifecycleUid() }, auth, log: () => undefined,
    });
    const gate = capped as unknown as { launching: Map<symbol, string | undefined>; reconciled: boolean };
    gate.reconciled = true;
    for (let i = 0; i < 8; i++) gate.launching.set(Symbol(`held-${i}`), `run-held${i}`);
    const first = await capped.resume({ runId }).then(() => undefined, (e: unknown) => e);
    const second = await capped.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("a resume refused at the admission cap is resource-exhausted and gives its slot back: the next attempt is refused the same way, never as a conflict on a run nobody is driving",
      code(first) === "resource-exhausted" && code(second) === "resource-exhausted" && capped.liveCount === 0, { first: code(first), second: code(second), live: capped.liveCount });
    c("and the refusal is not-executed and names the runs holding the launch slots",
      (first as { outcome?: string })?.outcome === "not-executed" && /\(run-held0, run-held1, .*run-held7\); nothing was written/.test(String((first as Error)?.message)), (first as Error)?.message);
    await capped.stop();
    // The boot gate refuses before any admission is read, so the served context here only needs
    // the shape: the issued caller on the versioned rail, as the manager's dispatcher hands it in.
    const served: EpServeContextT = {
      identity: { endpoint: "manager", instanceId: mintLifecycleUid(), epoch: 1 },
      subject: { plane: "request", rail: "v1", route: "one", endpoint: "manager", command: "run-start", target: null, caller, nonce: "n".repeat(22) },
      request: { v: 1, id: "i".repeat(22), op: { endpoint: "manager", command: "run-start" }, class: "ephemeral", replyExpected: true, from: { id: `${DEV_OWNER}.${id.id}`, name: id.id }, deadlineMs: 1000 },
    };
    const early = await hosting.start(served, { source: PURE, file: "pure.cotal.js" }).then(() => undefined, (e: unknown) => e);
    c("a start before the reconcile has returned is refused unavailable, never launched", code(early) === "unavailable" && hosting.liveCount === 0, early);
    const reconciling = hosting.reconcile();
    const during = await hosting.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("a resume of the very run the reconcile is taking back, arriving while it collects, is refused unavailable", code(during) === "unavailable", during);
    await reconciling;
    c("the reconcile took the parked run back: one live drive", hosting.liveCount === 1, hosting.liveCount);
    const after = await hosting.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("and once it has, a resume of that run is a conflict: one attempt per run", code(after) === "conflict" && hosting.liveCount === 1, after);
    // Started fresh on the successor at epoch 1, so the takeback is its epoch 2.
    const taken = await until(async () => { const v = await hosting.status({ runId }).catch(() => undefined); return v?.status?.epoch === 2 ? v : undefined; }, 15_000);
    c("the taken-back run is under epoch 2 with its pause still open", taken?.status?.epoch === 2 && pending(taken, "Ship it?") !== undefined, taken?.status);
    const answered = await hosting.answer({ runId, stepKey: "/checkpoint:approve#0", value: "go" }, "dana").then((v) => v, (e: unknown) => e);
    c("an answer through the host lands", typeof (answered as { answerId?: unknown })?.answerId === "string", answered);
    const done = await until(async () => { const v = await hosting.status({ runId }).catch(() => undefined); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
    c("and the run completes there", stateOf(done) === "completed", done?.status);
    c("the program's log line is written to the hosting manager's log", hostLog.includes(`run ${runId}: log resolved resolved`), hostLog.filter((line) => line.startsWith(`run ${runId}`)));
    // A fresh attempt may record its program and activation without ever noting running.
    const freshId = `run-${newTakeoverId()}${newTakeoverId()}`;
    const freshTakeover = newTakeoverId();
    const readerNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", runId, takeoverId: newTakeoverId() } }), tls: false }), maxReconnectAttempts: 0 });
    let original: Awaited<ReturnType<typeof readRunAdmission>>;
    let pins: NonNullable<Awaited<ReturnType<typeof readRunRecord>>>["spec"]["value"]["pins"];
    try {
      original = await readRunAdmission(await jetstreamManager(readerNc), spaceA, "manager", runId);
      pins = (await readRunRecord(await openRecordsBucket(readerNc, spaceA), "manager", runId))!.spec.value.pins;
    } finally { await readerNc.close(); }
    const admitNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint: "manager", runId: freshId } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const js = jetstream(admitNc);
      const createOnly = { create: async (key: string, data: Uint8Array) => {
        const h = headers();
        h.set("Nats-Expected-Last-Subject-Sequence", "0");
        return (await js.publish(`$KV.${admissionBucket(spaceA)}.${key}`, data, { headers: h })).seq;
      } } as unknown as Parameters<typeof createRunAdmission>[0];
      await createRunAdmission(createOnly, { ...original.admission, runId: freshId });
    } finally { await admitNc.close(); }
    const freshNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId: freshId, takeoverId: freshTakeover, instanceId: mintLifecycleUid(), epoch: 1 } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      await activateRun(jetstream(freshNc), await jetstreamManager(freshNc), { space: spaceA, runId: freshId, holder: `stopped.${freshTakeover}`, epoch: 1, fencingToken: 1, takeoverId: freshTakeover, at: Date.now(), expect: "new" });
      const kv = await openRecordsBucket(freshNc, spaceA);
      await createRunSpec(kv, "manager", freshId, { pins, createdAt: Date.now() });
      await recordRunProgram(kv, "manager", { v: 1, run: freshId, source: PURE, at: Date.now() });
    } finally { await freshNc.close(); }
    await hosting.resume({ runId: freshId });
    const fresh = await until(async () => { const v = await hosting.status({ runId: freshId }); return v.status?.state === "completed" ? v : undefined; }, 15_000);
    c("hosted resume recovers a fresh run with no first running note under epoch 2", fresh?.status?.epoch === 2 && fresh.status.fencingToken === 2, fresh?.status);
    // Revocation through the host (SPEC 14.8): the marker is written under a per-run admitter and a
    // hosted resume refuses by name, before any slot is spent on a drive.
    await hosting.revoke(runId, "operator", "withdrawn after review");
    const revokedResume = await hosting.resume({ runId }).then(() => undefined, (e: unknown) => e);
    c("a hosted resume of a revoked run is permission-denied naming who revoked it and why, and no drive is launched",
      code(revokedResume) === "permission-denied" && /revoked by operator \(withdrawn after review\)/.test(String((revokedResume as Error)?.message)) && hosting.liveCount === 0, revokedResume);
    await hosting.stop();
    // A user-auth mesh hosts no runs: the family is refused by name, and no host is stood up to
    // gate. The manager on a user-marked workspace, asked by a static caller holding `run`.
    const wsUser = mkdtempSync(join(tmpdir(), "cotal-runhost-wsUser-"));
    scratch.push(wsUser);
    mkdirSync(join(wsUser, ".cotal", "agents"), { recursive: true });
    saveSpaceAuth(authDir(wsUser), auth);
    mkdirSync(userAuthStateDir(wsUser, spaceA), { recursive: true });
    writeFileSync(join(userAuthStateDir(wsUser, spaceA), "idp.json"), "{}\n");
    recordMesh({ space: spaceA, server: brokerA.servers, root: wsUser, mode: "user", ts: new Date().toISOString() });
    // A second workspace is required so this manager is not the static successor.
    // The daemon already bound at wsA would then fail the store-identity challenge.
    // Unbind it first so start sees an absent rail (not a named store). Restore it
    // after this cell so A7's static successor still remints into the same store.
    await delivery?.stop().catch(() => {});
    delivery = undefined;
    const mgrU = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsUser });
    await mgrU.start();
    try {
      const serviceU = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
      const refused = (await invokeCommand(nc, spaceA, serviceU, "run-start", { source: PURE, file: "pure.cotal.js" }, { deadlineMs: 10_000, currentEpoch: async () => serviceU.responder.epoch })).reply;
      c("a user-auth mesh refuses run-start as unimplemented, naming the space: no host stands there, and no `--local` is offered", refused.ok === false && refused.error?.code === "unimplemented" && String(refused.error?.message).includes("user-auth space") && !String(refused.error?.message).includes("--local"), refused.error);
    } finally {
      await mgrU.stop({ withAgents: true });
      removeMesh(spaceA);
    }
    delivery = await bootDeliveryDaemon({
      space: spaceA, servers: brokerA.servers, auth,
      reloadStoreIdentity: workspaceSecretStore(wsA).identity,
    });
    mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
    await mgrB.start();
  }

  console.log("A7. `--local` on a static-auth mesh drives and answers under the run's own credentials");
  {
    // The mesh registry entry `cotal run` resolves the trust material through; the folder holds
    // the space signer, so the local drive mints the run-driver and run-operator profiles itself.
    recordMesh({ space: spaceA, server: brokerA.servers, root: wsA, mode: "auth", ts: new Date().toISOString() });
    const file = join(wsA, "cp-local.cotal.js");
    writeFileSync(file, CHECKPOINT);
    const LOGS: string[] = [];
    const realLog = console.log;
    console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    const cli = async (positionals: string[], values: Record<string, string | boolean> = {}): Promise<string> => {
      LOGS.length = 0;
      await runWorkflow({ values: { server: brokerA.servers, space: spaceA, local: true, ...values }, positionals, raw: [] });
      return LOGS.join("\n");
    };
    let localId = "", journal = "", answer = "", finished = "", answered = "";
    try {
      // The drive holds this process until the pause is answered; it runs beside the answer below.
      // A local start names its own ceiling (SPEC 14.8): the operator's evidence, on the command line.
      const driven = cli(["start"], { file, "admit-read": "none", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      for (let i = 0; i < 100 && localId === ""; i++) { await wait(100); localId = /starting run (run-[0-9a-f]+) on endpoint/.exec(LOGS.join("\n"))?.[1] ?? ""; }
      // A start that never names its run is graded below by name, not read further.
      if (localId !== "") {
        for (let i = 0; i < 50 && !journal.includes("asks        Ship it?"); i++) { await wait(200); journal = await cli(["journal", localId]); }
        answer = await cli(["answer", localId, "/checkpoint:approve#0"], { by: "dana", value: '"yes"' });
      }
      finished = await driven;
      if (localId !== "") answered = await cli(["journal", localId]);
    } finally {
      console.log = realLog;
      process.exitCode = undefined;
    }
    c("a local start on the auth broker activates under the run-driver credential it minted for itself", localId !== "", localId);
    c("a local journal read rides a one-shot run-operator READ credential", journal.includes("/checkpoint:approve#0  pending"), journal);
    // The receipt names the step, the value and the answer id; the answerer `--by` named is on the
    // journal's answered line.
    c("a local answer rides the ANSWERING form and names the answerer with --by",
      answer.includes("Answer accepted") && /Step:\s+\/checkpoint:approve#0/.test(answer) && /Value:\s+"yes"/.test(answer) && /Answer id:\s+\S+/.test(answer)
        && answered.split("\n").some((l) => l.includes("/checkpoint:approve#0") && l.includes("answered") && l.includes("dana")),
      { answer, answered });
    c("and the held local drive then completes", finished.includes(`run ${localId}: completed`), finished);
    // A revoked run is not resumed: the marker is written from the folder's trust material, the
    // resume refuses by name, and a second revoke is not an error.
    let revoked = "", again = "", resumed = "";
    // The CLI refuses through `console.error` + `process.exit(1)`; in-process, the exit is turned
    // into a throw and the message captured, so the refusal is read rather than the suite ended.
    const realError = console.error, realExit = process.exit;
    console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    console.error = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    process.exit = ((code?: number) => { throw new Error(`exit ${code}: ${LOGS.join("\n")}`); }) as never;
    try {
      revoked = await cli(["revoke", localId], { by: "dana", reason: "the review was withdrawn" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      again = await cli(["revoke", localId], { by: "dana", reason: "again" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      resumed = await cli(["resume", localId], { file }).then((out) => out, (e: Error) => `threw: ${e.message}`);
    } finally {
      console.log = realLog;
      console.error = realError;
      process.exit = realExit;
      process.exitCode = undefined;
    }
    c("`cotal run revoke --local` writes the revocation marker and says what it means", revoked.includes(`run ${localId} on manager: revoked by dana (the review was withdrawn)`), revoked);
    c("a second revoke is idempotent and keeps the first marker's reason", again.includes("revoked by dana (the review was withdrawn)"), again);
    c("a local resume of the revoked run is refused by name, before any drive", resumed.includes("threw:") && resumed.includes("revoked by dana"), resumed);
    // A local run's helper is bounded by the ceiling the operator named on the command line (SPEC 14.8).
    const reader = join(wsA, "reader-local.cotal.js");
    writeFileSync(reader, 'const h = await spawn({ name: "loc-reader", prompt: "You read review.", allowSubscribe: ["review"] }, { events: false });\nlog("seat", h.agent);\n');
    const wider = join(wsA, "wider-local.cotal.js");
    writeFileSync(wider, 'await spawn({ name: "loc-wide", prompt: "You read secret.", allowSubscribe: ["secret"] }, { events: false });\n');
    let readerOut = "", readerShow = "", widerOut = "";
    process.env.COTAL_DEFAULT_AGENT = "run-answer-stub";
    console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
    try {
      readerOut = await cli(["start"], { file: reader, "admit-read": "review", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
      const readerId = /starting run (run-[0-9a-f]+) on endpoint/.exec(LOGS.join("\n"))?.[1] ?? "";
      if (!readerOut.includes(": completed")) readerShow = await cli(["show", readerId]).then((out) => out, (e: Error) => `threw: ${e.message}`);
      widerOut = await cli(["start"], { file: wider, "admit-read": "review", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
    } finally {
      console.log = realLog;
      delete process.env.COTAL_DEFAULT_AGENT;
      process.exitCode = undefined;
    }
    c("a local run's helper reading a channel the operator admitted launches, and the run completes", readerOut.includes(": completed"), { readerOut, readerShow });
    c("a local run's helper reading past the admitted channels is refused, naming the channel and the --local ceiling",
      widerOut.includes("threw:") && widerOut.includes("allowSubscribe secret") && widerOut.includes("`--admit-read`"), widerOut);
    // A local run admitted before this release recorded the CLI's own holder id as its caller's uid
    // and its channels as chat subjects alone, so its helpers cannot be measured. The admission is
    // written as that release wrote it: create-only, under a one-shot run-admitter credential.
    const oldId = "run-00112233445566778899aabbccddeeff", oldActor = "cli_run_0a1b2c3d";
    const admitNc = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint: "manager", runId: oldId } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const js = jetstream(admitNc);
      const createOnly = { create: async (key: string, data: Uint8Array) => {
        const h = headers();
        h.set("Nats-Expected-Last-Subject-Sequence", "0");
        return (await js.publish(`$KV.${admissionBucket(spaceA)}.${key}`, data, { headers: h })).seq;
      } } as unknown as Parameters<typeof createRunAdmission>[0];
      await createRunAdmission(createOnly, {
        version: 1, space: spaceA, endpoint: "manager", runId: oldId, instanceId: "0a1b2c3d4e5f60718293a4b5c6",
        caller: { owner: DEV_OWNER, actor: oldActor, uid: "u_0a1b2c3d4e5f60718293" },
        ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "patterns", patterns: [chatSubject(spaceA, "*", "*", "review")] }, deny: [] } },
        provenance: { kind: "operator", by: oldActor, reason: "cotal run start --local --admit-read review --admit-publish none" },
        admittedAt: Date.now(),
      });
    } finally {
      await admitNc.drain().catch(() => admitNc.close());
    }
    const oldDriver = runDriverCaller(oldId);
    const oldSpawn = await mgrB!.startAgent({ name: "old-reader", agent: "run-answer-stub", persona: { prompt: "You read review." }, events: false, runId: oldId },
      principalKey(oldDriver.owner, oldDriver.actor).key, undefined, oldDriver);
    c("a local run admitted before this release is refused its helpers by name, and told to start again",
      oldSpawn.ok === false && String(oldSpawn.error).includes(`run ${oldId}'s admission records caller uid`) && String(oldSpawn.error).includes("Start the run again"), oldSpawn);
  }

  console.log("A8. the launch deadline a client uses outlives the manager's activation wait");
  c("RUN_LAUNCH_DEADLINE_MS > RUN_ACTIVATION_WAIT_MS, so the manager's own \"still launching\" refusal is what a slow activation reads as",
    RUN_LAUNCH_DEADLINE_MS > RUN_ACTIVATION_WAIT_MS, { RUN_LAUNCH_DEADLINE_MS, RUN_ACTIVATION_WAIT_MS });

  console.log("A8a. a restart takes back the whole runs beside three whose journals cannot be read");
  {
    const current = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
    callB = async (command, args) => (await invokeCommand(nc!, spaceA, current, command, args, { deadlineMs: 30_000, currentEpoch: async () => current.responder.epoch })).reply;
    await waitForRunGate(callB);
    const ids: string[] = [];
    for (const file of ["whole-1.cotal.js", "torn.cotal.js", "newer.cotal.js", "cut.cotal.js", "whole-2.cotal.js"]) {
      const r = await callB("run-start", { source: CHECKPOINT, file });
      const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
      if (!await until(async () => pending(await statusB(runId), "Ship it?"), 15_000)) throw new Error(`${file} did not park: ${JSON.stringify(r)}`);
      ids.push(runId);
    }
    await mgrB.stop({ withAgents: true });
    mgrB = undefined;
    /** Append to a run's journal as its driver, at the given place where there is one. */
    const append = async (runId: string, body: string, after?: number): Promise<number> => {
      const driver = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId, takeoverId: newTakeoverId(), instanceId: mintLifecycleUid(), epoch: 1 } }), tls: false }) });
      try { return (await jetstream(driver).publish(wfjSubject(spaceA, runId), body, after === undefined ? {} : { expect: { lastSubjectSequence: after } })).seq; }
      finally { await driver.close(); }
    };
    const step = (runId: string, extra: object) => JSON.stringify({ kind: "step", run: runId, at: Date.now(), entry: {}, ...extra });
    // The next record of the first run is numbered past the ones it would follow, as after a loss. The one of
    // the second is in a later format. The one of the third is cut off.
    const damaged = [
      { runId: ids[1]!, body: step(ids[1]!, { v: 1, n: 9 }), why: /journal entry 9 where entry \d was expected/ },
      { runId: ids[2]!, body: step(ids[2]!, { v: 2, n: 2 }), why: /has version 2, expected 1/ },
      { runId: ids[3]!, body: step(ids[3]!, { v: 1, n: 2 }).slice(0, -5), why: /at stream sequence \d+ is not JSON/ },
    ];
    const heads: number[] = [];
    for (const { runId, body } of damaged) heads.push(await append(runId, body));
    const reader = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", takeoverId: newTakeoverId() } }), tls: false }) });
    const lines: string[] = [];
    const real = { log: console.log, error: console.error };
    for (const k of ["log", "error"] as const) console[k] = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); real[k](...a); };
    try {
      const kv = await openRecordsBucket(reader, spaceA);
      const recorded = async () => (await Promise.all(ids.map(async (runId) => (await readRunRecord(kv, "manager", runId))?.status?.value))).map((s) => `${s?.state} ${s?.epoch}`).join(", ");
      for (const epoch of [2, 3]) {
        lines.length = 0;
        mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
        await mgrB.start();
        const want = `running ${epoch}, running 1, running 1, running 1, running ${epoch}`;
        await until(async () => await recorded() === want || undefined, 10_000);
        // Past the first retry, which a failed scan would start after a second.
        await wait(1_500);
        c(`restart ${epoch - 1} takes back both whole runs and leaves the other three parked`, await recorded() === want, await recorded());
        const named = (runId: string, why: RegExp) => lines.filter((l) => l.includes(`run ${runId} stays parked, its journal cannot be read: `) && why.test(l)).length;
        c(`restart ${epoch - 1} names each of the three once with its reason, and the scan does not fail`,
          damaged.every(({ runId, why }) => named(runId, why) === 1)
            && !lines.some((l) => l.includes("boot reconcile failed")) && lines.some((l) => l.includes("took back 2 run(s)")), lines);
        if (epoch === 2) { await mgrB.stop({ withAgents: true }); mgrB = undefined; }
      }
      const successor = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
      callB = async (command, args) => (await invokeCommand(nc!, spaceA, successor, command, args, { deadlineMs: 30_000, currentEpoch: async () => successor.responder.epoch,
        ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}) })).reply;
      for (const runId of [ids[0]!, ids[4]!]) await callB("run-answer", { runId, stepKey: "/checkpoint:approve#0", value: "go" });
      const done = "completed 3, running 1, running 1, running 1, completed 3";
      await until(async () => await recorded() === done || undefined, 15_000);
      c("both whole runs take an answer after the second restart and complete", await recorded() === done, await recorded());
      // The broker takes an append only at the end of the run's journal, so each still ends with its damaged record.
      const ends = await Promise.all(damaged.map(({ runId }, i) => append(runId, "{}", heads[i]!).then(() => true, (e: Error) => e.message)));
      c("neither restart wrote to a damaged journal", ends.every((end) => end === true), ends);
    } finally {
      Object.assign(console, real);
      await reader.close();
    }
  }

  console.log("A8b. a manager that starts leaves the runs of a live one alone, and takes over those of one that is gone");
  {
    const started = await callB("run-start", { source: CHECKPOINT, file: "beside.cotal.js" });
    const runId = (started.data as { runId?: string } | undefined)?.runId ?? "";
    if (!await until(async () => pending(await statusB(runId), "Ship it?"), 15_000)) throw new Error(`beside.cotal.js did not park: ${JSON.stringify(started)}`);
    const reader = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", takeoverId: newTakeoverId() } }), tls: false }) });
    const lines: string[] = [];
    const real = { log: console.log, error: console.error };
    const hosts: InstanceType<typeof RunHosting>[] = [];
    let beside: InstanceType<typeof Manager> | undefined;
    try {
      const kv = await openRecordsBucket(reader, spaceA);
      const recorded = async () => (await readRunRecord(kv, "manager", runId))?.status?.value;
      const before = await recorded();
      const wsQ = mkdtempSync(join(tmpdir(), "cotal-runhost-wsQ-"));
      scratch.push(wsQ);
      mkdirSync(join(wsQ, ".cotal", "agents"), { recursive: true });
      saveSpaceAuth(authDir(wsQ), auth);
      for (const k of ["log", "error"] as const) console[k] = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); real[k](...a); };
      beside = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsQ });
      await beside.start();
      const scanned = await until(async () => lines.find((l) => /workflow-run boot reconcile: (left|took back) /.test(l)), 15_000);
      await wait(1_500);
      const after = await recorded();
      c("a second manager that starts leaves the run with the live manager that drives it",
        before?.state === "running" && after?.state === "running" && after.epoch === before.epoch && after.holder === before.holder, { before, after });
      c("and its log says that it left the run", /left \d+ run\(s\) recorded running to the managers that have them/.test(scanned ?? ""), scanned);
      await beside.stop({ withAgents: true });
      beside = undefined;
      const answered = await callB("run-answer", { runId, stepKey: "/checkpoint:approve#0", value: "go" });
      await until(async () => (await recorded())?.state === "completed" || undefined, 15_000);
      const done = await recorded();
      c("the run then takes its answer and completes where it was started", answered.ok && done?.state === "completed" && done.epoch === before?.epoch, { answered, done });

      const second = await callB("run-start", { source: CHECKPOINT, file: "orphan.cotal.js" });
      const orphanId = (second.data as { runId?: string } | undefined)?.runId ?? "";
      if (!await until(async () => pending(await statusB(orphanId), "Ship it?"), 15_000)) throw new Error(`orphan.cotal.js did not park: ${JSON.stringify(second)}`);
      const orphan = async () => (await readRunRecord(kv, "manager", orphanId))?.status?.value;
      await mgrB!.stop({ withAgents: true });
      mgrB = undefined;
      const left = await orphan();
      const holderA = left?.holder.slice(0, left.holder.lastIndexOf(".")) ?? "";
      const row = (instanceId: string, holder: string) => ({ instanceId, holder, runtime: "pty", root: "/elsewhere", pid: 1, since: Date.now() });
      const hostFor = (live: ReturnType<typeof row>[], instanceId = mintLifecycleUid()) => {
        const id = principalKey(DEV_OWNER, newIdentity().id).key;
        const host = new RunHosting({
          space: spaceA, servers: brokerA.servers, endpoint: "manager", instanceId, liveManagers: async () => live, orphanWaitMs: 1_500,
          holder: { id, lifecycleUid: mintLifecycleUid() }, auth, log: (line: string) => void lines.push(line),
        });
        hosts.push(host);
        return { host, live: row(instanceId, id) };
      };
      const takenBy = async (host: InstanceType<typeof RunHosting>, epoch: number) =>
        await until(async () => { const v = await host.status({ runId: orphanId }); return v.status?.epoch === epoch ? v : undefined; }, 15_000);
      const first = left?.epoch ?? 0;
      // The live manager that drives the run started it, or took it over.
      for (const live of [[row(instanceA, holderA)], [row(mintLifecycleUid(), holderA)]]) await hostFor(live).host.reconcile();
      await wait(4_000);
      c("a run stays with the live manager that drives it", (await orphan())?.epoch === first && hosts.every((h) => h.liveCount === 0), { left, now: await orphan() });

      // The starter is gone and another manager takes the run. The starter comes back and leaves it there. Then the other one restarts.
      const instanceB = mintLifecycleUid();
      const heir = hostFor([], instanceB);
      await heir.host.reconcile();
      c("a run that no live manager drives is not taken at once", heir.host.liveCount === 0 && (await orphan())?.epoch === first, { left, now: await orphan() });
      const taken = await takenBy(heir.host, first + 1);
      c("and is taken over after the wait, with its question still open", taken !== undefined && pending(taken, "Ship it?") !== undefined, { left, now: await orphan() });
      const starter = hostFor([heir.live], instanceA);
      await starter.host.reconcile();
      await wait(4_000);
      const kept = await orphan();
      await heir.host.stop();
      const restarted = hostFor([starter.live], instanceB);
      await restarted.host.reconcile();
      const back = await takenBy(restarted.host, first + 2);
      c("a manager that restarts gets back a run it took over, also when the one that started it is live without it",
        kept?.epoch === first + 1 && starter.host.liveCount === 0 && back !== undefined && pending(back, "Ship it?") !== undefined, { kept, now: await orphan() });
    } finally {
      Object.assign(console, real);
      await beside?.stop({ withAgents: true });
      for (const host of hosts) await host.stop();
      await reader.close();
    }
    mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
    await mgrB.start();
    const again = await resolveService(nc, spaceA, "manager", caller, { deadlineMs: 10_000 });
    callB = async (command, args) => (await invokeCommand(nc!, spaceA, again, command, args, { deadlineMs: 30_000, currentEpoch: async () => again.responder.epoch,
      ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}) })).reply;
    await waitForRunGate(callB);
  }

  console.log("A8c. a restart keeps a run's own default timeout, and a damaged record parks only its own run");
  {
    const start = async (source: string, file: string, asks: string, extra: Record<string, unknown> = {}): Promise<string> => {
      const r = await callB("run-start", { source, file, ...extra });
      const runId = (r.data as { runId?: string } | undefined)?.runId ?? "";
      if (!await until(async () => pending(await statusB(runId), asks), 15_000)) throw new Error(`${file} did not park: ${JSON.stringify(r)}`);
      return runId;
    };
    const lines: string[] = [];
    const real = { log: console.log, error: console.error };
    /** Stop the manager, do something to the records it left, and start it again in the same folder. */
    const restart = async (meanwhile: () => Promise<void> = async () => {}): Promise<void> => {
      await mgrB?.stop({ withAgents: true });
      await meanwhile();
      lines.length = 0;
      mgrB = new Manager({ space: spaceA, servers: brokerA.servers, runtime: "pty", workspaceRoot: wsA });
      await mgrB.start();
      const next = await resolveService(nc!, spaceA, "manager", caller, { deadlineMs: 10_000 });
      callB = async (command, args) => (await invokeCommand(nc!, spaceA, next, command, args, { deadlineMs: 30_000, currentEpoch: async () => next.responder.epoch,
        ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}) })).reply;
      await waitForRunGate(callB);
    };
    const takenBack = async (runId: string, epoch: number) => {
      const v = await until(async () => { const now = await statusB(runId); return now?.status?.epoch === epoch ? now : undefined; }, 10_000);
      return v ?? await statusB(runId);
    };
    for (const k of ["log", "error"] as const) console[k] = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); real[k](...a); };
    const reader = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: "manager", takeoverId: newTakeoverId() } }), tls: false }) });
    try {
      const TIMED = 'await checkpoint("first", "First?", { timeout: "10m" });\nawait checkpoint("second", "Second?");\nawait checkpoint("third", "Third?");\n';
      const timed = await start(TIMED, "timed.cotal.js", "First?", { timeout: "20m" });
      const windowOf = async (asks: string) => {
        const row = await until(async () => pending(await statusB(timed), asks), 15_000);
        return row?.deadlineAt === undefined ? undefined : Math.round((row.deadlineAt - row.startedAt) / 60_000);
      };
      await restart();
      await takenBack(timed, 2);
      await callB("run-answer", { runId: timed, stepKey: "/checkpoint:first#0", value: "go" });
      const second = await windowOf("Second?");
      await restart();
      await takenBack(timed, 3);
      await callB("run-answer", { runId: timed, stepKey: "/checkpoint:second#0", value: "go" });
      c("a question first asked after a restart keeps the default timeout the run was started with, and after a second restart too",
        second === 20 && await windowOf("Third?") === 20, { second, third: await windowOf("Third?") });
      const kept = join(wsA, ".cotal", spaceSegment(spaceA), "run-timeouts", timed);
      const during = existsSync(kept);
      await callB("run-answer", { runId: timed, stepKey: "/checkpoint:third#0", value: "go" });
      const ended = await until(async () => { const v = await statusB(timed); return stateOf(v) === "completed" ? v : undefined; }, 15_000);
      c("and nothing of it is left once the run has ended", during && ended !== undefined && !existsSync(kept), { during, after: existsSync(kept), state: ended?.status?.state });

      const whole = await start(CHECKPOINT, "whole.cotal.js", "Ship it?");
      const program = await start(CHECKPOINT, "newer-program.cotal.js", "Ship it?");
      const status = await start(CHECKPOINT, "torn-status.cotal.js", "Ship it?");
      const kv = await openRecordsBucket(reader, spaceA);
      const key = { program: `program.manager.${program}`, status: `run.manager.${status}.status` };
      /** Write one record of a run as its driver. */
      const write = async (runId: string, at: string, body: string): Promise<void> => {
        const driver = await connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: "manager", runId, takeoverId: newTakeoverId(), instanceId: mintLifecycleUid(), epoch: 9 } }), tls: false }) });
        try { await jetstream(driver).publish(`$KV.${recordsBucket(spaceA)}.${at}`, body); }
        finally { await driver.close(); }
      };
      const good = { program: "", status: "" };
      // One program carries a field this release does not know, and one status is cut off.
      await restart(async () => {
        good.program = (await kv.get(key.program))!.string();
        good.status = (await kv.get(key.status))!.string();
        await write(program, key.program, JSON.stringify({ ...JSON.parse(good.program) as object, later: true }));
        await write(status, key.status, good.status.slice(0, -5));
      });
      const back = await takenBack(whole, 2);
      // Past the first retry, which a failed scan would start after a second.
      await wait(1_500);
      c("a restart takes back the whole run beside two whose records cannot be read", back?.status?.epoch === 2 && pending(back, "Ship it?") !== undefined, back?.status);
      const named = (runId: string, why: RegExp) => lines.filter((l) => l.includes(`run ${runId} stays parked, its record cannot be read: `) && why.test(l)).length;
      c("names each of the two once with its reason, and the scan does not fail",
        named(program, /carries the unknown field "later"/) === 1 && named(status, /does not decode as JSON/) === 1 && !lines.some((l) => l.includes("boot reconcile failed")), lines);
      await write(program, key.program, good.program);
      await write(status, key.status, good.status);
      await restart();
      const both = [await takenBack(program, 2), await takenBack(status, 2)];
      c("and both are taken back by the next start once their records can be read", both.every((v) => v?.status?.epoch === 2 && pending(v, "Ship it?") !== undefined), both.map((v) => v?.status));
      for (const runId of [whole, program, status]) await callB("run-answer", { runId, stepKey: "/checkpoint:approve#0", value: "go" });
      const finished = await until(async () => (await Promise.all([whole, program, status].map(async (runId) => stateOf(await statusB(runId))))).every((state) => state === "completed") || undefined, 15_000);
      c("all three then take their answer and complete", finished === true);
    } finally {
      Object.assign(console, real);
      await reader.close();
    }
  }

  console.log("A9. the same manager resumes a hosted run after a broker outage");
  {
    const file = join(wsA, "outage.cotal.js");
    writeFileSync(file, 'await sleep("2s", { name: "before" }); await sleep("1s", { name: "after" });');
    const cli = async (...args: string[]) => (await execFile(process.execPath,
      [resolve("bin/dist/cotal.js"), "run", ...args, "--space", spaceA, "--server", brokerA.servers, "--json"],
      { cwd: wsA, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1" }, timeout: 30_000 })).stdout;
    const creds = await mintCreds(auth, newIdentity(), "delivery");
    const timerConnection = () => connect({ servers: brokerA.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: -1 });
    let timerNc = await timerConnection();
    // A step waits out an outage, so the broker goes away with the record of the first sleep's end.
    const { append } = RunJournalStore.prototype;
    let ended = false, stopped!: () => void;
    const brokerStopped = new Promise<void>((go) => { stopped = go; });
    RunJournalStore.prototype.append = async function (entry) {
      if (entry.name === "before" && entry.state === "settled") { ended = true; await brokerStopped; }
      return append.call(this, entry);
    };
    try {
      const timer = await startTimerWriter(timerNc, spaceA);
      void timer.done.catch(() => {});
      const start = JSON.parse(await cli("start", "--file", file));
      const runId: string = start.result.result.runId;
      const show = async (): Promise<RunStatusViewT> => JSON.parse(await cli("show", runId)).result.view;
      const parked = await until(async () => {
        const view = await show();
        return pendingStep(view, "/sleep:before#0") !== undefined ? view : undefined;
      }, 15_000);
      if (!parked) throw new Error("the outage run never parked at its first sleep");
      if (!await until(async () => ended || undefined, 15_000)) throw new Error("the first sleep never ended");
      const errors: string[] = [];
      const realError = console.error;
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); realError(...args); };
      try {
        await brokerA.interrupt(async () => {
          stopped();
          const interrupted = await until(async () => errors.find(line => line.includes(runId)
            && line.includes('"released" status write did not land')), 80_000);
          if (!interrupted) throw new Error("the outage did not interrupt a journal append");
        });
      } finally {
        console.error = realError;
        await timerNc.close();
        await timer.stop();
      }
      timerNc = await timerConnection();
      const restarted = await startTimerWriter(timerNc, spaceA);
      void restarted.done.catch(() => {});
      const completed = await until(async () => {
        const view = await show().catch(() => undefined);
        return view?.status?.state === "completed" ? view : undefined;
      }, 45_000);
      const activations = completed?.journal.flatMap(row => row.kind === "activation" ? [row.epoch] : []);
      c("the original manager replays and activates exactly one successor without a resume command",
        JSON.stringify(activations) === "[1,2]" && completed?.status?.holder.split(".")[0] === parked.status?.holder.split(".")[0], activations);
      c("the recovered run completes both recorded sleeps", ["before", "after"].every(name =>
        completed?.journal.some(row => row.kind === "step" && row.step === `/sleep:${name}#0` && row.outcome === "ok")), completed?.journal);
      await restarted.stop();
    } finally {
      RunJournalStore.prototype.append = append;
      stopped();
      await timerNc.close();
    }
  }

  await nc.drain().catch(() => undefined);
  nc = undefined;
  await mgrB?.stop({ withAgents: true });
  mgrB = undefined;
} catch (e) {
  fail++;
  console.log("  ✗ FAIL: phase A threw", (e as Error).stack ?? String(e));
  // Phase B reuses `mgr`, so a phase-A manager a throw left running must stop here, seats with it,
  // or it keeps driving runs and logging into phase B's captured output.
  try { await mgr?.stop({ withAgents: true }); } catch { /* reported by the teardown census */ }
  try { await mgrB?.stop({ withAgents: true }); } catch { /* reported by the teardown census */ }
  mgr = undefined;
  mgrB = undefined;
}

// ── Phase B: open broker, the shipped `cotal run` client ─────────────────────────────────────
try {
  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const spaceB = "runhost-open";
  const sd = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}runhost-js-`));
  scratch.push(sd);
  const broker = spawnProc("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", sd], { stdio: "ignore" });
  teardownOnSignal(broker, sd);
  kids.push(broker);
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { up = (await probeConnect(server, { timeoutMs: 400 })).ok; if (!up) await wait(120); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  await setupSpaceStreams({ servers: server, space: spaceB });
  const wsB = mkdtempSync(join(tmpdir(), "cotal-runhost-wsB-"));
  scratch.push(wsB);
  mkdirSync(join(wsB, ".cotal", "agents"), { recursive: true });
  recordMesh({ space: spaceB, server, root: wsB, mode: "open", ts: new Date().toISOString() });
  const file = join(wsB, "cp.cotal.js");
  writeFileSync(file, CHECKPOINT);
  const runCli = (...args: string[]) => execFile(process.execPath, [resolve("bin/dist/cotal.js"), "run", ...args], {
    cwd: wsB, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" }, timeout: 30_000,
  });
  const { stdout: localList } = await runCli("list", "--local", "--plain");
  c("B0. The local list on a broker-only open mesh keeps the local journal and offers offline simulation instead of start",
    localList.includes("Open meshes cannot host workflow runs.") && ["cotal", "pnpm cotal"].some((cli) =>
      localList.includes(`${cli} r show <run-id> --local`) && localList.includes(`${cli} r simulate <file>`) && !localList.includes(`${cli} r start`)), localList);
  const { stdout: hostedList, stderr: hostedListErrors } = await runCli("--space", spaceB, "--server", server, "--plain");
  c("B0b. The hosted list on a broker-only open mesh succeeds and points to the local inventory and offline simulation",
    hostedList.includes("Open meshes cannot host workflow runs.") && hostedListErrors === "" && ["cotal", "pnpm cotal"].some((cli) =>
      hostedList.includes(`${cli} r list --local --space ${spaceB} --server '${server}'`) && hostedList.includes(`${cli} r simulate <file>`)
        && !hostedList.includes(`${cli} r start`)), { hostedList, hostedListErrors });
  const selectors = ["--endpoint", "custom", "--space", spaceB, "--server", server, "--json"];
  const missing = ["show", "run-missing", ...selectors];
  const lookup = (...flags: string[]) => runCli(...missing, ...flags).catch((error: { code?: number; stdout: string; stderr: string }) => error);
  const [direct, local, pinned] = await Promise.all([lookup(), lookup("--local"), lookup("--on", mintLifecycleUid())]);
  const missingResult = JSON.parse(direct.stdout || "{}");
  c("B0d. Unpinned show on a broker-only open mesh reports a missing run just as an explicit local read does",
    "code" in direct && direct.code === 2 && direct.stderr === "" && direct.stdout === local.stdout && missingResult.error?.code === "TARGET_NOT_FOUND"
      && missingResult.target?.space === spaceB && missingResult.target?.endpoint === "custom" && missingResult.target?.run === "run-missing"
      && missingResult.error?.remedy === `list the recorded runs with \`cotal run list --local --space ${spaceB} --server '${server}' --endpoint custom --json\``, direct);
  const pinnedError = JSON.parse(pinned.stdout || "{}").error;
  c("B0e. An explicit manager pin does not read the broker journal",
    "code" in pinned && pinned.code === 2 && pinned.stderr === "" && pinnedError?.code === "TARGET_UNAVAILABLE"
      && pinnedError?.remedy.endsWith("a stack started with --no-manager has none"), pinned);
  const inventoryArgs = ["list", "--endpoint", "custom", "--space", spaceB, "--server", server, "--json"];
  const hostedInventory = await runCli(...inventoryArgs);
  const localInventory = await runCli(...inventoryArgs, "--local");
  const unchecked = JSON.parse(hostedInventory.stdout);
  const checked = JSON.parse(localInventory.stdout);
  c("B0c. Workflow JSON distinguishes an unchecked broker-only inventory from a checked empty endpoint",
    hostedInventory.stderr === "" && unchecked.outcome === "ok" && unchecked.completeness === "not-checked"
      && unchecked.result?.kind === "runs" && unchecked.result.items?.length === 0
      && unchecked.warnings?.length === 1 && unchecked.warnings[0]?.code === "TARGET_UNAVAILABLE"
      && unchecked.warnings[0]?.message.includes("Add `--local` to this command")
      && localInventory.stderr === "" && checked.outcome === "ok" && checked.completeness === "complete"
      && checked.result?.kind === "runs" && checked.result.items?.length === 0
      && checked.warnings?.length === 1 && checked.warnings[0]?.code === "ENDPOINT_HAS_NO_RUNS"
      && checked.warnings[0]?.target.endpoint === "custom", { hostedInventory, localInventory });
  const brokerOnlyStart = await runCli("start", "./cp.cotal.js", "--json").catch((error: { code?: number; stdout?: string }) => error);
  const plainStart = await runCli("start", "./cp.cotal.js", "--plain").catch((error: { code?: number; stderr?: string }) => error);
  const refusal = JSON.parse(brokerOnlyStart.stdout || "{}");
  const openStartRemedy = "test the program offline with `cotal r simulate <file>`, or use a static-auth mesh to host the run";
  c("B0a. Hosted start on a broker-only open mesh gives the same simulation and static-auth guidance in JSON and plain output",
    "code" in brokerOnlyStart && brokerOnlyStart.code === 2 && refusal.outcome === "refused" && refusal.target?.space === spaceB
      && refusal.error?.code === "UNSUPPORTED" && refusal.error?.message === "an open mesh cannot host workflow runs because it does not issue caller authority or record run admission"
      && refusal.error?.remedy === openStartRemedy
      && "code" in plainStart && plainStart.code === 2
      && plainStart.stderr?.split("\n").some((line) => line.trim() === openStartRemedy) === true, { refusal, plainStart });
  mgr = new Manager({ space: spaceB, servers: server, runtime: "pty", workspaceRoot: wsB });
  await mgr.start();

  const LOGS: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
  const cli = async (positionals: string[], values: Record<string, string | boolean> = {}): Promise<string> => {
    LOGS.length = 0;
    await runWorkflow({ values: { server, space: spaceB, ...values }, positionals, raw: [] });
    return LOGS.join("\n");
  };
  // An open mesh issues no caller authority and keeps no admission store (SPEC 14.8), so it hosts
  // no run and admits no local one: both refusals name the fact. The hosted one is classified for
  // the command kernel; the local one goes through `console.error` +
  // `process.exit(1)`, captured here the way A7 captures them.
  const realError = console.error, realExit = process.exit;
  console.error = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
  process.exit = ((code?: number) => { throw new Error(`exit ${code}: ${LOGS.join("\n")}`); }) as never;
  let hostedOut = "", localOut = "", ps = "", plainPs = "";
  let hostedRefusal: { outcome?: unknown; code?: unknown } | undefined, unknownRun: { outcome?: unknown; code?: unknown; message?: unknown } | undefined;
  let unknownPin: { outcome?: unknown; code?: unknown; message?: unknown; remedy?: unknown } | undefined, pinMs = -1, pinnedPs = "";
  const madeUp = mintLifecycleUid();
  try {
    hostedOut = await cli(["start"], { file }).then((out) => out, (e: Error) => { hostedRefusal = e as typeof hostedRefusal; return `threw: ${e.message}`; });
    localOut = await cli(["start"], { file, local: true, "admit-read": "none", "admit-publish": "none" }).then((out) => out, (e: Error) => `threw: ${e.message}`);
    // `--json` writes one result envelope straight to stdout, so the listing is read there.
    const realWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => { LOGS.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)); return true; }) as typeof process.stdout.write;
    try { ps = await cli(["ps"], { json: true }); } finally { process.stdout.write = realWrite; }
    plainPs = await cli(["ps"], { plain: true });
    await cli(["show", "run-00000000000000000000000000000000"], { json: true }).catch((e: unknown) => { unknownRun = e as typeof unknownRun; });
    // A pin that names no running manager is refused before any describe, so it does not wait out
    // the describe's deadline, and it names the manager that does run.
    const startedAt = Date.now();
    await cli(["ps"], { on: madeUp }).catch((e: unknown) => { unknownPin = e as typeof unknownPin; });
    pinMs = Date.now() - startedAt;
    const named = /the one running is ([a-z0-9]+)\./.exec(String(unknownPin?.message ?? ""))?.[1];
    if (named !== undefined) pinnedPs = await cli(["ps"], { on: named }).then(() => "ok", (e: Error) => `threw: ${e.message}`);
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exit = realExit;
    process.exitCode = undefined;
  }
  c("B1. `cotal run start` on an open mesh with a manager is still refused as UNSUPPORTED", hostedRefusal?.outcome === "refused" && hostedRefusal.code === "UNSUPPORTED" && hostedOut.includes("an open mesh cannot host workflow runs"), hostedOut);
  c("B2. `cotal run start --local` on an open mesh is refused before any drive: no admission store stands there", localOut.includes("threw: exit 1") && localOut.includes("an open mesh keeps no admission store"), localOut);
  const listed = (() => { try { return JSON.parse(ps) as { command?: unknown; outcome?: unknown; target?: { space?: unknown }; result?: { kind?: unknown; items?: unknown } }; } catch { return undefined; } })();
  c("B3. `cotal run ps` still reads there, and lists nothing", listed?.command === "run" && listed.outcome === "ok" && listed.target?.space === spaceB
    && listed.result?.kind === "runs" && Array.isArray(listed.result.items) && listed.result.items.length === 0, ps);
  c("B3a. The open mesh list explains that it cannot host runs and offers offline simulation instead of start",
    plainPs.includes("Open meshes cannot host workflow runs.") && plainPs.includes("cotal r simulate <file>") && !plainPs.includes("cotal r start"), plainPs);
  c("B4. `cotal run show` of a run the manager holds no record of is refused TARGET_NOT_FOUND for the command kernel", unknownRun?.outcome === "refused" && unknownRun.code === "TARGET_NOT_FOUND" && String(unknownRun.message).includes("no record"), unknownRun);
  c("B5. `cotal run ps --on <id>` naming no running manager is refused TARGET_NOT_FOUND at once, naming the pin and the manager that runs",
    unknownPin?.outcome === "refused" && unknownPin.code === "TARGET_NOT_FOUND" && pinMs < 5_000
      && String(unknownPin.message).startsWith(`--on ${madeUp} names no manager running for space ${spaceB}; the one running is `) && !/ep\.v1|rail|SPEC/.test(String(unknownPin.message))
      && /^run it again with --on [a-z0-9]+, or without --on$/.test(String(unknownPin.remedy)), { unknownPin, pinMs });
  c("B6. and the manager it names is the running one: `run ps --on` that id reads", pinnedPs.includes("ok"), pinnedPs);
  await mgr.stop({ withAgents: true });
  mgr = undefined;
  const recordedId = "run-recorded";
  const recordedAt = Date.now();
  const fixture = await connect({ servers: server });
  try {
    await createRunSpec(await openRecordsBucket(fixture, spaceB), "custom", recordedId, {
      pins: { seed: "recorded", startedAt: recordedAt, yieldEvery: 1, stepBudget: 1, effectCeiling: 1, languageVersion: "1" }, createdAt: recordedAt,
    });
    const takeoverId = newTakeoverId();
    await activateRun(jetstream(fixture), await jetstreamManager(fixture), {
      space: spaceB, runId: recordedId, holder: `fixture.${takeoverId}`, epoch: 1, fencingToken: 1, takeoverId, at: recordedAt, expect: "new",
    });
  } finally { await fixture.close(); }
  const recorded = await runCli("show", recordedId, ...selectors);
  const recordedResult = JSON.parse(recorded.stdout);
  c("B7. Unpinned show reads a recorded journal at the requested endpoint directly from the broker",
    recorded.stderr === "" && recordedResult.outcome === "ok" && recordedResult.target?.space === spaceB
      && recordedResult.result?.view?.runId === recordedId && recordedResult.result.view.endpoint === "custom"
      && recordedResult.result.view.journal.some((row: RunJournalRowT) => row.kind === "activation" && row.epoch === 1), recorded);
} catch (e) {
  fail++;
  console.log("  ✗ FAIL: phase B threw", (e as Error).stack ?? String(e));
}

// Teardown runs on the failing path too, so a phase that threw with seats up still takes them down.
// Phase A's own catch already stopped `mgrB`; `mgr` here is phase B's.
try { await nc?.drain(); } catch { /* teardown */ }
try { await mgr?.stop({ withAgents: true }); } catch { /* teardown */ }
try { await delivery?.stop(); } catch { /* teardown */ }
await successorRelay?.close();
{
  // An unverifiable seat is a failure here, never an exit: the cell cannot claim a clean teardown
  // for a process whose identity it could not check.
  const leftBehind = await awaitSeatsExited(ownedSeats, 5_000);
  c("teardown: no seat process this suite's managers spawned outlives the managers' own stop",
    leftBehind.running.length === 0 && leftBehind.unverifiable.length === 0, leftBehind);
  // Bounded fallback for a red run: SIGKILL only a recorded seat whose start identity still
  // verifies. An unverifiable one is refused and reported, never signalled.
  const { signalled, refused } = killVerifiedSeats(ownedSeats);
  if (signalled.length) console.log(`  ! SIGKILLed verified seat processes left running: ${signalled.join(", ")}`);
  if (refused.length) console.log(`  ! refused to signal seats with unverifiable identity: ${JSON.stringify(refused)}`);
  const stillUp = await awaitSeatsExited(ownedSeats, 5_000);
  if (stillUp.running.length) console.log(`  ! seat processes still running after SIGKILL: ${stillUp.running.join(", ")}`);
}

const EXPECTED_CELLS = 142;
if (pass + fail !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE — ran ${pass + fail} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  fail += 1;
}
rc = fail === 0 ? 0 : 1;
for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* gone */ } }
await brokerA.stop().catch(() => undefined);
for (const d of scratch) rmSync(d, { recursive: true, force: true });
console.log(`run-host-live.smoke: ${pass} passed, ${fail} failed`);
process.exit(rc);
