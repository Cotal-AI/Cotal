/**
 * `cotal run`, against a real broker.
 *
 * The command layer is thin on purpose — every verb is composition over exports the other suites
 * already prove — so what THIS suite tests is the composition: that the values/positionals a
 * dispatcher hands `runWorkflow` reach a broker as a start, a resume, a listing, a journal render,
 * and a checkpoint answer, through the command's own connection (the raw `--server` + unregistered
 * `--space` escape hatch, the same one `spawn-from-anywhere` proves for the CLI).
 *
 * Run ids are minted by the driver, never supplied (the records table forbids caller-supplied
 * ids), so the suite learns each id the way an operator does: from the `starting run <id>` line.
 *
 * A mesh sleep needs the mediated timer writer, which is the delivery daemon's loop and not the
 * command's, so the completing program here is pure and the durable effect exercised end-to-end is
 * a checkpoint — its resolve path needs no timer.
 *
 * A local start whose program fails reports the failure the run's status records: `OPERATION_FAILED`,
 * exit 5, its language code's catalog title or else the first line of the message, and
 * `run show --local` as the next step.
 *
 * Run: pnpm smoke:runtime-run-command   (needs nats-server on PATH; part of smoke:ci)
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager, jetstream } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  isReachable, createSpaceAuth, serverConfig, setupSpaceStreams, mintCreds, newIdentity, standaloneConnectOpts,
  replayRunJournal, openRecordsBucket, readRunRecord, admissionBucket, revocationKey, recordsBucket, listRunMigrations,
  revokeRunAdmission, recordAtomicKey, recordSpecKey, recordStatusKey, RECORD_KINDS, mintLifecycleUid, EpEnvelopeError,
  buildClusterArtifacts, buildClusterDocument, contractArtifactCanonicalBytes, contractStoreContext, deriveReplySubject,
  ensureContractStore, openServerConfig, parseEpSubject, publishContractArtifact, singleDocumentClosure,
  activateRun, lastActivation, writeRunStatus, findCommand, parseCommandArgs, readCheckpointStatus, registry, type Command, type RunStatusView,
} from "@cotal-ai/core";
import { authDir, clearCurrent, exitCode, isCommandFailure, recordMesh, recordPreparedSpace, saveSpaceAuth, setCurrent, shellPath } from "@cotal-ai/workspace";
import { CATALOG, type JournalEntry } from "@cotal-ai/lang";
import { runWorkflow, journalOutcomeOf, journalStepRow } from "../src/index.js";
import { printRunDetail } from "../src/workflow-views.js";
import { cotalLangRunHost } from "../src/run-host.js";
import { pickFreePort } from "./_free-port.js";
import { openTelemetryIntake, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

// The command resolves its mesh through the registry under COTAL_HOME. Pin that to scratch and drop
// every ambient COTAL_* so the operator's own meshes never enter the suite.
const home = mkdtempSync(join(tmpdir(), "cotal-wfjcmd-home-"));
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
process.env.COTAL_HOME = home;

// A static-auth broker: a local run is admitted under the ceiling the operator names, and the
// admission store only exists on an auth mesh (SPEC 14.8), so an open broker hosts no run at all.
const SPACE = "wfjcmd";
const PORT = await pickFreePort();
const sd = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}wfjcmd-`));
const auth = await createSpaceAuth(SPACE);
writeFileSync(join(sd, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(sd, "js") }));
const broker = spawn("nats-server", ["-c", join(sd, "server.conf")], { stdio: "ignore" });
teardownOnSignal(broker);
const servers = `nats://127.0.0.1:${PORT}`;

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; } else { fail++; console.error("  ✗ FAIL:", n, extra ?? ""); } };
const done = () => {
  try { broker.kill("SIGKILL"); } catch { /* already gone */ }
  for (const d of [sd, home, root]) rmSync(d, { recursive: true, force: true });
};
process.on("exit", done);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 60 && !up; i += 1) {
  up = await isReachable(servers, { creds: await mintCreds(auth, newIdentity(), "probe") }).catch(() => false);
  if (!up) await wait(100);
}
if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
await setupSpaceStreams({ servers, space: SPACE, creds: await mintCreds(auth, newIdentity(), "provisioner") });
const EP = "manager";
let takeovers = 100;
// The suite reads records and journals the way an operator does: a run-operator credential minted
// per read, pinned to the one run and the one takeover it replays. An admin credential holds no
// records read row on this mesh, so the suite cannot ride one; the command mints its own for every
// verb.
const asOperator = async <T>(runId: string, use: (planes: { nc: Awaited<ReturnType<typeof connect>>; runId: string; takeoverId: string }) => Promise<T>, endpoint = EP): Promise<T> => {
  const takeoverId = `t${(takeovers += 1)}`;
  const creds = await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint, runId, takeoverId } });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try { return await use({ nc, runId, takeoverId }); } finally { await nc.drain().catch(() => {}); }
};
const record = (runId: string) => asOperator(runId, async ({ nc }) => readRunRecord(await openRecordsBucket(nc, SPACE), EP, runId));
const journal = (runId: string, endpoint = EP) => asOperator(runId, async ({ nc, takeoverId }) =>
  replayRunJournal(jetstream(nc), await jetstreamManager(nc), SPACE, runId, takeoverId), endpoint);
/** A revocation marker written RAW, under the same one-shot `run-admitter` profile `revoke` mints.
 *  The exported writer validates what it writes, so a marker the reader cannot read has to be
 *  created past it. The marker key is create-only and never removed (SPEC 14.8), so it stays. */
const writeMarker = async (runId: string, value: unknown, endpoint = EP): Promise<void> => {
  const creds = await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint, runId } });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const kv = await new Kvm(nc).open(admissionBucket(SPACE));
    await kv.create(revocationKey(endpoint, runId), new TextEncoder().encode(JSON.stringify(value)));
  } finally { await nc.drain().catch(() => {}); }
};
// The registered mesh the command resolves: this space's trust material under a scratch root.
const root = mkdtempSync(join(tmpdir(), "cotal-wfjcmd-root-"));
mkdirSync(join(root, ".cotal"), { recursive: true });
saveSpaceAuth(authDir(root), auth);
recordMesh({ space: SPACE, server: servers, root, mode: "auth", ts: new Date().toISOString() });

// The command prints to console.log; the suite reads what an operator would read.
const LOGS: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => { LOGS.push(a.map(String).join(" ")); };
const captured = () => LOGS.join("\n");
/** What a command wrote to stderr, captured only while `withStderr` runs it, so the suite's own
 *  `✗ FAIL` lines keep reaching the terminal. */
const ERRS: string[] = [];
const withStderr = async <T>(run: () => Promise<T>): Promise<T> => {
  const origError = console.error;
  console.error = (...a: unknown[]) => { ERRS.push(a.map(String).join(" ")); };
  try { return await run(); } finally { console.error = origError; }
};
const reset = () => { LOGS.length = 0; ERRS.length = 0; process.exitCode = undefined; };
/** The minted id, read from the `starting run <id>` line exactly as an operator would. */
const startedId = () => /starting run (run-[0-9a-f]+) on endpoint/.exec(captured())?.[1];
/** One run's row in the `run ps` table, and its "Recorded state" column. The table indents its rows
 *  and separates columns by at least two spaces, while a state such as `admission revoked` holds one. */
const lines = () => captured().replace(/\x1b\[[0-9;]*m/g, "").split("\n");
const psRow = (runId: string) => lines().find((l) => l.includes(runId))?.trim() ?? "";
const stateOf = (row: string) => row.split(/\s{2,}/)[2];
/** Whether a rendered table row ends with these cells, each matched whole. */
const rendered = (...cells: string[]) => lines().some((l) => {
  const row = l.trim().split(/\s{2,}/);
  return row.length >= cells.length && row.slice(-cells.length).every((cell, i) => cell === cells[i]);
});

/** One command invocation, as the dispatcher would hand it over. A local start is admitted under
 *  the ceiling the operator names (SPEC 14.8); these programs touch no channel, so it is `none`.
 *  The ceilings are `start` flags, and the run grammar refuses them on any other verb. */
const wf = (positionals: string[], values: Record<string, string | boolean | undefined> = {}) =>
  runWorkflow({ values: { server: servers, space: SPACE, local: true, ...(positionals[0] === "start" ? { "admit-read": "none", "admit-publish": "none" } : {}), ...values }, positionals, raw: [] });
/** Capture the JSON envelope a command writes straight to stdout. */
const readEnvelope = async (run: () => Promise<void>): Promise<{ result?: unknown; warnings?: Array<{ code?: string; message?: string; target?: { run?: string } }> } | undefined> => {
  const chunks: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); return true; }) as typeof process.stdout.write;
  try { await run(); } finally { process.stdout.write = write; }
  try { return JSON.parse(chunks.join("")); } catch { return undefined; }
};
const envelopeOf = (positionals: string[], values: Record<string, string> = {}) =>
  readEnvelope(() => wf(positionals, { json: true, ...values }));
type JournalRowJson = { step?: string; schema?: unknown; answer?: { value?: unknown; by?: unknown; artifact?: unknown; answerId?: unknown; at?: unknown } };
type RunRowJson = { runId?: string; endpoint?: string; state?: string; programHash?: string; revoked?: { by?: string; reason?: string }; revocationUnreadable?: string };

const PURE = join(sd, "pure.cotal.js");
writeFileSync(PURE, 'const xs = [1, 2, 3];\nlog("doubled", xs.map((x) => x * 2));\n');
const CHECKPOINT = join(sd, "checkpoint.cotal.js");
const CHECKPOINT_SCHEMA = { choice: "string", count: "number" };
writeFileSync(CHECKPOINT, `const d = await checkpoint("approve", "Ship it?", { schema: ${JSON.stringify(CHECKPOINT_SCHEMA)} });\nlog("resolved", d.status);\n`);
const RACE = join(sd, "race.cotal.js");
writeFileSync(RACE, 'const r = await race({\n  eins: () => checkpoint("eins", "First?"),\n  zwei: () => checkpoint("zwei", "Second?"),\n}, { name: "doppel" });\nlog("won", r.index);\n');
const ASKING = join(sd, "asking.cotal.js");
writeFileSync(ASKING, 'const a = { agent: "dev#u", persona: "dev" };\nconst v = await ask(a, { name: "size", schema: { estimate: "number" } });\nlog("estimate", v.estimate);\n');

/** Start the checkpoint program and wait for its pause to open, so the run's record genuinely reads
 *  `running` while a cell reads it. The drive comes back unsettled: the caller answers it. */
const holdAtCheckpoint = async (endpoint = EP): Promise<{ rid: string; open: boolean; driven: Promise<unknown> }> => {
  const driven = wf(["start"], { file: CHECKPOINT, endpoint }).catch(() => undefined);
  let R: string | undefined;
  for (let i = 0; i < 100 && R === undefined; i += 1) { await wait(50); R = startedId(); }
  const rid = R ?? "";
  let open = false;
  for (let i = 0; i < 100 && !open; i += 1) {
    await wait(200);
    const back = await journal(rid, endpoint).catch(() => undefined);
    for (const r of back?.records ?? []) {
      if (r.record.kind !== "step") continue;
      const e = r.record.entry as JournalEntry;
      if (e.kind === "checkpoint" && e.state === "pending") open = true;
    }
  }
  return { rid, open, driven };
};

/** Answer a checkpoint the way the cells above do, with one bounded retry on the arming race: the
 *  journal's pending row can be readable before the checkpoint's KV spec record is, and an answer
 *  that lands in that window is refused with "no record on endpoint" rather than accepted. The
 *  record is the driver's own write and lands within milliseconds, so a single retry after a beat
 *  resolves it; a pause that genuinely never armed keeps refusing and fails the cell. */
const answerCheckpoint = async (rid: string): Promise<true | Error> => {
  for (let attempt = 0; ; attempt += 1) {
    const r = await wf(["answer", rid, "/checkpoint:approve#0"], { by: "smoke", value: '"yes"' }).then(() => undefined, (e: Error) => e);
    if (r === undefined) return true;
    if (attempt >= 5 || !r.message.includes("no record on endpoint")) return r;
    await wait(200);
  }
};

// ── 1) start: a pure program completes through the command, under a minted id ────────────────
let P = "";
{
  reset();
  // A publish ceiling formats a chat subject with the holder as actor; `none` skips that boundary.
  let startError: unknown;
  try { await wf(["start"], { file: PURE, "admit-publish": "workflow.check" }); } catch (error) { startError = error; }
  c("local authenticated publish admission accepts its generated holder identity", startError === undefined, startError);
  if (startError !== undefined) {
    origLog(`run-command: ${ok} ok, ${fail} failed`);
    throw startError;
  }
  P = startedId() ?? "";
  c("start mints and announces the run id", P !== "", captured());
  c("start drives a pure program to completion", captured().includes(`run ${P}: completed`), captured());
  c("a completing start leaves the exit code alone", process.exitCode === undefined, process.exitCode);
  const rec = await record(P);
  c("and the run record says completed", rec?.status?.value.state === "completed", rec?.status?.value.state);
}

// ── 2) ps: the listing shows the record ──────────────────────────────────────────────────────
{
  reset();
  await wf(["ps"]);
  c("ps lists the run", captured().includes(P), captured());
  c("with its state", captured().includes("completed"), captured());
}

// ── 3) journal: the durable records render ───────────────────────────────────────────────────
{
  reset();
  await wf(["journal", P]);
  c("journal prints the activation", captured().includes("activation"), captured());
}

// ── 3b) the journal's outcome column names a settled checkpoint's disposition ────────────────
// #1439: an expired checkpoint and an answered one both printed `ok`, because the render took the
// settled STATUS, and the status of a settled checkpoint is `ok` either way. The disposition lives
// in the settled RESULT (`resolved` / `expired`); the render now reads it there. A real expiry
// needs the mediated timer writer a local start cannot arm (the command's own contract, above), so
// these cells pin the pure renderer against every branch and the `answer` section proves the
// resolved side end to end.
{
  const base = { v: 1, seq: 1, run: "r", scope: "s", kind: "checkpoint", name: "approve", occurrence: 0, inputHash: "h", state: "settled", status: "ok" } as JournalEntry;
  c("an answered checkpoint renders resolved, not the settled status",
    journalOutcomeOf({ ...base, result: { outcome: "resolved", at: 1 } }) === "resolved",
    journalOutcomeOf({ ...base, result: { outcome: "resolved", at: 1 } }));
  c("an expired checkpoint renders expired, not the settled status",
    journalOutcomeOf({ ...base, result: { outcome: "expired", at: 1 } }) === "expired",
    journalOutcomeOf({ ...base, result: { outcome: "expired", at: 1 } }));
  c("a settled non-checkpoint result keeps the settled status",
    journalOutcomeOf({ ...base, result: { value: 42 } }) === "ok",
    journalOutcomeOf({ ...base, result: { value: 42 } }));
  c("a failed step keeps its status and error code",
    journalOutcomeOf({ ...base, status: "failed", error: { code: "L4000", kind: "checkpoint", message: "no" } }) === "failed (L4000)",
    journalOutcomeOf({ ...base, status: "failed", error: { code: "L4000", kind: "checkpoint", message: "no" } }));
  const failedRow = journalStepRow(4, { ...base, status: "failed", error: { code: "L4000", kind: "checkpoint", message: "not admitted" } });
  c("a failed step row carries the recorded error message beside its code",
    failedRow.errorCode === "L4000" && failedRow.errorMessage === "not admitted",
    failedRow);
  const answered = journalStepRow(1, { ...base, result: { outcome: "resolved", value: 42, by: "operator", artifact: "artifact://proof", answerId: "answer-1", at: 123 } });
  c("a resolved pause row carries only the accepted answer facts the journal holds",
    answered.answer?.value === 42 && answered.answer.by === "operator" && answered.answer.artifact === "artifact://proof"
      && answered.answer.answerId === "answer-1" && answered.answer.at === 123,
    answered.answer);
  const expired = journalStepRow(2, { ...base, result: { outcome: "expired", value: "stale", by: "nobody", answerId: "answer-expired", at: 456 } });
  c("an expired pause row carries no answer",
    expired.outcome === "expired" && expired.answer === undefined,
    expired);
  const ordinary = journalStepRow(3, { ...base, kind: "notify", result: { outcome: "resolved", value: 99, by: "not-an-answer", answerId: "answer-2", at: 789 } });
  c("a non-pause step cannot expose answer-shaped result fields",
    ordinary.answer === undefined,
    ordinary);
  const pending = { ...base, state: "pending", status: undefined } as JournalEntry;
  for (const schema of [{}, { nested: { type: "string" } }, null, false]) {
    const row = journalStepRow(1, { ...pending, external: { asks: "Which?", schema } });
    c(`an open checkpoint preserves the recorded schema ${JSON.stringify(schema)}`,
      Object.hasOwn(row, "schema") && JSON.stringify(row.schema) === JSON.stringify(schema));
  }
  c("a legacy pending checkpoint without a recorded schema invents none",
    !Object.hasOwn(journalStepRow(1, { ...pending, external: { asks: "Which?" } }), "schema"));
  c("an open hold does not borrow the earlier attempt's schema",
    !Object.hasOwn(journalStepRow(1, { ...pending, external: { asks: "Old?", schema: CHECKPOINT_SCHEMA }, hold: { asks: "New?" } }), "schema"));
}

// #12136: a step row names the agents the step produced or addressed, from what each handler
// already records. The entries below carry the shapes the shipped handlers write: a spawn's and a
// participant's settled handle, a turn's accepted seat, the agent an ask and a monitor bind, the
// agents a notify binds.
{
  const DEV = "dev-1#s0000000000000000000000001", OPS = "ops-1#s0000000000000000000000002";
  const entry = (kind: string, more: Partial<JournalEntry>) =>
    ({ v: 1, seq: 1, run: "r", scope: "", kind, name: kind, occurrence: 0, inputHash: "h", state: "settled", status: "ok", ...more }) as JournalEntry;
  const agents = (e: JournalEntry) => JSON.stringify(journalStepRow(1, e).agents);
  const cells: Array<[string, JournalEntry, string[] | undefined]> = [
    ["a settled spawn names the agent it made", entry("spawn", { result: { kind: "spawned", agent: DEV, persona: "dev" }, external: { goalId: "g" } }), [DEV]],
    ["a spawn still pending names none yet", entry("spawn", { state: "pending", status: undefined, external: { goalId: "g" } }), undefined],
    ["a settled participant names its handle", entry("participant", { result: { kind: "participant", agent: OPS } }), [OPS]],
    ["a participant names its bound handle while pending", entry("participant", { state: "pending", status: undefined, external: { owner: "o", actor: "ops-1", uid: "s0000000000000000000000002", name: "ops-1", host: "h" } }), [OPS]],
    ["an accepted turn names the seat it addressed, pending", entry("turn", { state: "pending", status: undefined, external: { goalId: "g", name: "dev-1", owner: "o", actor: "a", uid: "s0000000000000000000000001", deadlineAt: 9 } }), [DEV]],
    ["and settled", entry("turn", { result: { status: "done" }, external: { goalId: "g", name: "dev-1", owner: "o", actor: "a", uid: "s0000000000000000000000001", deadlineAt: 9 } }), [DEV]],
    ["a turn refused before acceptance names none", entry("turn", { status: "failed", error: { code: "L4002", kind: "turn", message: "down" } }), undefined],
    ["an ask names the agent it bound", entry("ask", { state: "pending", status: undefined, external: { attempt: 1, askToken: "t", agent: DEV, deadlineAt: 9 } }), [DEV]],
    ["an ask recorded before it bound an agent names none", entry("ask", { state: "pending", status: undefined, external: { attempt: 1, askToken: "t", deadlineAt: 9 } }), undefined],
    ["a monitor names the agent it bound", entry("monitor", { result: null, external: { agent: DEV } }), [DEV]],
    ["a notify names every agent it told", entry("notify", { result: null, external: { at: 5, agents: [DEV, OPS] } }), [DEV, OPS]],
    ["a notify recorded before it bound its agents names none", entry("notify", { result: null, external: { at: 5 } }), undefined],
    ["a sleep names none", entry("sleep", { result: null }), undefined],
    ["a checkpoint's addressee is not an agent the step acted on", entry("checkpoint", { state: "pending", status: undefined, external: { asks: "?", addressee: DEV, agent: DEV } }), undefined],
  ];
  for (const [name, e, want] of cells) c(name, agents(e) === JSON.stringify(want), agents(e));
  c("the agent cells all ran", cells.length === 14, cells.length);
}

// A terminal resume changes neither the recorded holder nor the journal and emits no program output.
const checkTerminalResume = async (runId: string, state: "completed" | "failed") => {
  const before = (await record(runId))?.status;
  const entries = (await journal(runId)).records;
  reset();
  const refused = await wf(["resume", runId]).then(() => undefined, (e: Error) => e);
  c(`local resume refuses a ${state} run without running its program`,
    before?.value.state === state && isCommandFailure(refused) && refused.outcome === "refused"
      && refused.code === "LIFECYCLE_BLOCKED" && refused.message.includes(`already ${state}`) && captured() === "", { refused, output: captured() });
  c(`local resume leaves the ${state} run's holder and journal unchanged`,
    JSON.stringify((await record(runId))?.status) === JSON.stringify(before)
      && JSON.stringify((await journal(runId)).records) === JSON.stringify(entries));
};
await checkTerminalResume(P, "completed");

// For the takeover fixtures, pure code records no effects. Put its status back at the point where
// the holder stopped before recording completion, with the existing activation and pins intact.
const interruptedPureRun = async (runId: string) => {
  const { revision, value } = (await record(runId))!.status!;
  const pin = { endpoint: EP, runId, takeoverId: `t${(takeovers += 1)}`, instanceId: mintLifecycleUid(), epoch: value.epoch };
  const creds = await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: pin });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    await writeRunStatus(await openRecordsBucket(nc, SPACE), EP, runId, { ...value, state: "running" }, revision);
  } finally { await nc.close(); }
  return value;
};

reset();
await wf(["start"], { file: PURE });
const takeoverRun = startedId()!;

// An attempt can activate and stop before its first status note. The command must advance past
// that durable fence, not reuse the status token under a different holder.
{
  const before = await interruptedPureRun(takeoverRun);
  const takeoverId = `t${(takeovers += 1)}`;
  const creds = await mintCreds(auth, newIdentity(), "run-driver", { runDriver: { endpoint: EP, runId: takeoverRun, takeoverId, instanceId: mintLifecycleUid(), epoch: before.epoch + 1 } });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    await activateRun(jetstream(nc), await jetstreamManager(nc), { space: SPACE, runId: takeoverRun, holder: "stopped-before-note", epoch: before.epoch + 1, fencingToken: before.fencingToken + 1, takeoverId, at: Date.now(), expect: "existing" });
  } finally { await nc.close(); }
  c("interrupted activation leaves the status token behind", (await record(takeoverRun))?.status?.value.fencingToken === before.fencingToken);
  reset();
  await wf(["resume", takeoverRun]);
  const after = (await record(takeoverRun))!.status!.value;
  c("local resume advances beyond the unnoted activation and completes", captured().includes(`run ${takeoverRun}: completed`) && after.fencingToken === before.fencingToken + 2 && after.epoch === before.epoch + 2, { output: captured(), after });
  c("the resumed holder matches the authoritative journal fence", lastActivation((await journal(takeoverRun)).records)?.holder === after.holder);
  await checkTerminalResume(takeoverRun, "completed");
}

// The refusal block that once sat here (a `worktree` spawn held on the not-yet-durable seam) went
// with the seam: every effect the language defines performs on this host now, so no program can
// drive a hold on a manager-less broker. The hold rendering itself is graded where the halt is
// raised, in the lang engine suites.

// ── 6) answer: an open checkpoint is resolved through the command ────────────────────────────
{
  reset();
  const driven = wf(["start"], { file: CHECKPOINT });
  let C: string | undefined;
  for (let i = 0; i < 100 && C === undefined; i += 1) { await wait(50); C = startedId(); }
  c("the driven start announces its minted id before settling", C !== undefined, captured());
  const cid = C ?? "";
  let open = false;
  for (let i = 0; i < 100 && !open; i += 1) {
    await wait(200);
    const back = await journal(cid).catch(() => undefined);
    for (const r of back?.records ?? []) {
      if (r.record.kind !== "step") continue;
      const e = r.record.entry as JournalEntry;
      if (e.kind === "checkpoint" && e.state === "pending") open = true;
    }
  }
  c("the checkpoint opens durably", open);
  const mismatch = await wf(["resume", cid], { file: PURE }).then(() => undefined, (error: unknown) => error);
  c("a local resume with different source refuses before taking over the pending run",
    isCommandFailure(mismatch) && mismatch.code === "CONFLICT" && exitCode(mismatch.outcome, mismatch.code) === 2
      && JSON.stringify(mismatch.target) === JSON.stringify({ space: SPACE, endpoint: EP, run: cid, file: PURE })
      && mismatch.remedy?.includes("omit --file") === true, mismatch);
  // WHAT IT ASKS, at the surface an operator answers from. `answer <run> <stepKey>` is the whole
  // interface to a checkpoint, and the render used to give the address without the question:
  // everything durable held the input HASH, so learning what "approve" meant took a trip back to
  // the source. Read while the pause is OPEN, because that is when the question is a worklist.
  await wf(["journal", cid]);
  c("the journal render shows an open pause's question under the step an answer is addressed by",
    rendered("/checkpoint:approve#0", "pending") && captured().includes("Needs an answer") && rendered("/checkpoint:approve#0", "Ship it?"),
    lines().filter((l) => l.includes("checkpoint") || l.includes("Ship it")).join(" | "));
  c("the open checkpoint prints its schema as JSON beside its step",
    captured().includes(`Schema for /checkpoint:approve#0: ${JSON.stringify(CHECKPOINT_SCHEMA)}`));
  const openView = (await envelopeOf(["journal", cid]))?.result as { view?: { journal?: JournalRowJson[] } } | undefined;
  c("show --json carries the checkpoint's recorded schema",
    JSON.stringify(openView?.view?.journal?.filter((r) => r.step === "/checkpoint:approve#0").at(-1)?.schema) === JSON.stringify(CHECKPOINT_SCHEMA));
  const step = "/checkpoint:private-answer-step#0", intake = await openTelemetryIntake();
  const cli = join(import.meta.dirname, "../../../bin/cotal.ts");
  const wrongAnswer = await new Promise<{ status: number | string | null | undefined; output: string }>(resolve => {
    execFile(process.execPath, ["--import", import.meta.resolve("tsx"), cli, "run", "answer", cid, step,
      "--local", "--space", SPACE, "--by", "smoke", "--value", "null", "--json"], {
      cwd: root, timeout: 60_000, env: { ...process.env, HOME: home, DO_NOT_TRACK: undefined, CI: undefined,
        COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url },
    }, (error, output) => resolve({ status: error?.code, output }));
  }).finally(async () => {
    await intake.waitForCommand();
    intake.server.close();
  });
  const local = wrongAnswer.status === 2 && wrongAnswer.output.includes("TARGET_NOT_FOUND") && wrongAnswer.output.includes(step) &&
    wrongAnswer.output.includes("no step is recorded under that key");
  c("an unknown checkpoint answer preserves the missing step locally", local, { status: wrongAnswer.status });
  const events = intake.received.filter(event => event.event === "command"), [event] = events;
  const payload = JSON.stringify(event ?? {}), privateFree = !payload.includes("private-answer-step") && !payload.includes(cid);
  c("an unknown checkpoint answer keeps its run and step out of telemetry", events.length === 1 && event?.command === "run" &&
    event.subcommand === "answer" && event.exitCode === 2 && event.outcome === "refused" && event.errorCode === "TARGET_NOT_FOUND" &&
    event.errorMessage === "the workflow answer target was not found" && event.errorStack === null && privateFree,
  { count: events.length, code: event?.errorCode, privateFree });
  // A THROW here must fail the cell rather than kill the suite: the holder-bound presenter is the
  // load-bearing part of `answer`, and a suite that dies names no claim.
  // Its receipt is the hosted path's, read here as the envelope `--json` writes to stdout.
  const receiptOut: string[] = [];
  const stdoutWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { receiptOut.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); return true; }) as typeof process.stdout.write;
  const answered = await wf(["answer", cid, "/checkpoint:approve#0"], { by: "smoke", value: '"yes"', artifact: "artifact://run-command", json: true })
    .then(() => true, (e: Error) => e)
    .finally(() => { process.stdout.write = stdoutWrite; });
  const receipt = (() => { try { return JSON.parse(receiptOut.join("")) as { result?: { kind?: string; result?: { settle?: { settle?: string } }; answer?: { step?: string; value?: unknown; artifact?: string; valueGiven?: boolean } } }; } catch { return undefined; } })();
  c("answer presents as the arming holder and is accepted", answered === true, answered);
  c("and its receipt reports the resumed settle and echoes the step, value and artifact it filed",
    receipt?.result?.kind === "run-receipt" && receipt.result.result?.settle?.settle === "resumed"
      && receipt.result.answer?.step === "/checkpoint:approve#0" && receipt.result.answer.value === "yes" && receipt.result.answer.artifact === "artifact://run-command" && receipt.result.answer.valueGiven === true,
    receiptOut.join(""));
  // Bounded on purpose: a refused answer leaves the run paused forever, and a suite that awaits it
  // unconditionally HANGS on that defect instead of failing on it. A hang is not a red.
  const outcome = await Promise.race([driven.then(() => "completed"), wait(15_000).then(() => "still-paused")]);
  c("and the held start completes", outcome === "completed" && captured().includes(`run ${cid}: completed`), outcome);
  // The answered pause is settled by the time the run completed, so the render's outcome column
  // carries the disposition the settle named — the other half of #1439, read back the way an
  // operator reads it. Read AFTER completion: the driver appends the settle asynchronously, and a
  // journal read taken straight off the answer command can still show the pause pending.
  reset();
  await wf(["journal", cid]);
  c("the answered checkpoint renders resolved, not the settled status ok",
    rendered("/checkpoint:approve#0", "resolved"),
    lines().filter((l) => l.includes("checkpoint")).join(" | "));
  // The pause's earlier pending rows stay in the journal, so only its last row may decide whether
  // it still needs an answer.
  c("a settled pause is no longer listed as needing an answer, and Next offers no answer",
    !captured().includes("Needs an answer") && !captured().includes("cotal r answer") && !captured().includes("Schema for"),
    lines().filter((l) => l.includes("Needs an answer") || l.includes("r answer")).join(" | "));
  c("the text render shows the accepted value, answerer and artifact on the pause's answered line",
    lines().some((l) => l.includes("/checkpoint:approve#0") && l.includes("answered") && l.includes('"yes"') && l.includes("smoke") && l.includes("artifact://run-command")),
    lines().filter((l) => l.includes("answered")).join(" | "));
  // The JSON result carries the same facts on the settled row.
  const shown = await envelopeOf(["journal", cid]);
  const settled = (shown?.result as { view?: { journal?: JournalRowJson[] } } | undefined)?.view?.journal
    ?.find((r) => r.step === "/checkpoint:approve#0" && r.answer !== undefined);
  c("show --json carries the accepted value, answerer, artifact, answer id and time on the settled pause",
    settled?.answer?.value === "yes" && settled.answer.by === "smoke" && settled.answer.artifact === "artifact://run-command"
      && typeof settled.answer.answerId === "string" && typeof settled.answer.at === "number" && !Object.hasOwn(settled, "schema"),
    settled ?? shown);
  // A long value is cut in the table, so one answer cannot widen every row to its own width.
  const long = "z".repeat(1000);
  reset();
  await wf(["amend", cid, "/checkpoint:approve#0"], { by: "smoke", value: JSON.stringify(long) });
  // Its receipt printed the whole value on one line; it is cut there the same way.
  c("the amend receipt cuts the long value, and a line says so and points to --json",
    lines().some((l) => /^ +Value: +"z{100,}…$/.test(l)) && !captured().includes(long) && Math.max(...lines().map((l) => l.length)) < 400
      && captured().includes("A value longer than 120 characters is cut here; --json carries it whole."),
    { longest: Math.max(...lines().map((l) => l.length)) });
  const amendReceipt = (await envelopeOf(["amend", cid, "/checkpoint:approve#0"], { by: "smoke", value: JSON.stringify(long) }))?.result as { answer?: { value?: unknown } } | undefined;
  c("the amend receipt's --json carries the long value whole", amendReceipt?.answer?.value === long, typeof amendReceipt?.answer?.value);
  reset();
  await wf(["journal", cid]);
  const amendedLine = lines().find((l) => l.includes("/checkpoint:approve#0") && l.includes("amended")) ?? "";
  c("a long amended value is cut in the Answers table, and a line says so and points to --json",
    amendedLine.includes(`"${"z".repeat(100)}`) && amendedLine.includes("…") && !amendedLine.includes(long) && Math.max(...lines().map((l) => l.length)) < 400
      && captured().includes("A value longer than 120 characters is cut here; --json carries it whole."),
    { amendedLine: amendedLine.slice(0, 300), longest: Math.max(...lines().map((l) => l.length)) });
  const amendedRow = ((await envelopeOf(["journal", cid]))?.result as { view?: { journal?: Array<JournalRowJson & { amendments?: Array<{ value?: unknown }> }> } } | undefined)?.view?.journal
    ?.find((r) => r.step === "/checkpoint:approve#0" && r.amendments !== undefined);
  c("show --json still carries the long value whole", amendedRow?.amendments?.at(-1)?.value === long, amendedRow?.amendments?.length);
}

// ── 6b) an answer to a run whose driver is gone ───────────────────────────────────────────────
// The driver is a process of its own and is killed while the checkpoint is open. The answer is
// accepted all the same, so the view has to say that the run did not go on with it.
{
  let said = "";
  const driver = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "../../../bin/cotal.ts"), "run", "start", "--file", CHECKPOINT,
    "--local", "--space", SPACE, "--admit-read", "none", "--admit-publish", "none"], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: home, DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1" },
  });
  teardownOnSignal(driver);
  const gone = new Promise<void>((resolve) => driver.once("exit", () => resolve()));
  driver.stdout.on("data", (chunk: Buffer) => { said += chunk.toString("utf8"); });
  driver.stderr.on("data", (chunk: Buffer) => { said += chunk.toString("utf8"); });
  let rid = "", open = false;
  for (let i = 0; i < 300 && !open; i += 1) {
    await wait(200);
    rid = /starting run (run-[0-9a-f]+) on endpoint/.exec(said)?.[1] ?? "";
    if (rid === "") continue;
    const back = await journal(rid).catch(() => undefined);
    const step = back?.records.findLast((r) => r.record.kind === "step")?.record;
    const entry = step?.kind === "step" ? step.entry as JournalEntry : undefined;
    const token = entry?.kind === "checkpoint" && entry.state === "pending" ? entry.requestId : undefined;
    open = token !== undefined && await asOperator(rid, async ({ nc }) => (await readCheckpointStatus(await openRecordsBucket(nc, SPACE), { endpoint: EP, token }))?.value.state === "waiting");
  }
  driver.kill("SIGKILL");
  await gone;
  c("a run's driver is killed while its checkpoint is open", open && (await record(rid))?.status?.value.state === "running", said);
  const key = "/checkpoint:approve#0";
  reset();
  await wf(["journal", rid]);
  c("before the answer the checkpoint needs one, and nothing is said about a missing driver",
    captured().includes("Needs an answer") && captured().includes("cotal r answer") && !captured().includes("not recorded yet"), captured());
  reset();
  await wf(["answer", rid, key], { by: "smoke", value: "7" });
  c("the answer is accepted with no driver there", captured().includes("Answer accepted"), captured());
  reset();
  await wf(["journal", rid]);
  c("after it the view lists the answer as not recorded yet and offers no second answer",
    rendered(key, "pending") && !captured().includes("Needs an answer") && !captured().includes("cotal r answer")
      && lines().some((l) => l.includes(key) && l.includes("not recorded yet") && l.includes("7") && l.includes("smoke")) && !captured().includes("The run acted on"), captured());
  c("and it says how the run goes on",
    captured().includes(`The run has not recorded the answer to ${key} yet.`) && captured().includes("Start the manager that had it again, or resume the run."), captured());
  const row = ((await envelopeOf(["journal", rid]))?.result as { view?: { journal?: Array<JournalRowJson & { state?: string }> } } | undefined)?.view?.journal?.findLast((r) => r.step === key);
  c("show --json carries the answer on the step's pending row", row?.state === "pending" && row.answer?.value === 7 && row.answer.by === "smoke", row);
  const again = await wf(["answer", rid, key], { by: "smoke", value: "8" }).then(() => undefined, (e: unknown) => e);
  c("a second answer is refused as settled", isCommandFailure(again) && again.message.includes("already settled"), again);
  reset();
  const resumed = await Promise.race([wf(["resume", rid]).then(() => "completed"), wait(20_000).then(() => "still-paused")]);
  c("a resume goes on with the first answer and completes the run", resumed === "completed" && captured().includes(`run ${rid}: completed`), { resumed, output: captured() });
  reset();
  await wf(["journal", rid]);
  c("then the answer reads as acted on",
    lines().some((l) => l.includes(key) && l.includes("answered") && l.includes("7")) && !captured().includes("not recorded yet"), captured());
  // The hosted view names the command that continues the run; a released run needs no second look.
  const waitingView = (state: "running" | "released"): RunStatusView => ({ runId: rid, endpoint: EP, spec: {} as never, status: { state } as never,
    journal: [{ n: 1, kind: "step", step: key, effect: "checkpoint", name: "approve", state: "pending", outcome: "pending", startedAt: 1, asks: "Ship it?", answer: { answerId: "a1", value: 7, by: "smoke", at: 2 } }] });
  reset();
  printRunDetail(SPACE, waitingView("running"), { space: SPACE, on: "m".repeat(26) });
  c("the hosted view offers the resume on the same manager", captured().includes(`cotal r resume ${rid} --space ${SPACE} --on ${"m".repeat(26)}`), captured());
  reset();
  printRunDetail(SPACE, waitingView("released"), { space: SPACE });
  c("a released run is told to resume at once", captured().includes("Resume it, and it goes on with that answer.") && captured().includes(`cotal r resume ${rid} --space ${SPACE}`) && !captured().includes("read the run again first"), captured());
  const revokedText = (["running", "released"] as const).map((state) => {
    reset();
    printRunDetail(SPACE, { ...waitingView(state), revoked: { by: "smoke-operator", reason: "withdrawn" } }, { space: SPACE });
    return captured();
  });
  c("a revoked run keeps its answer and is never told to resume or to start its manager again",
    revokedText.every((text) => text.includes(`The answer to ${key} is saved, but the run's admission is revoked`) && !/resume the run|resume it|cotal r resume|start the manager/i.test(text)), revokedText);
}

// ── 6a) a race names the branch it took, and a losing branch's answer is not acted on ─────────
// F380: run show listed every answered pause as acted on and named no race winner, and an answer a
// losing branch's pause accepted before it was cancelled was listed nowhere.
{
  const race = { v: 1, seq: 1, run: "r", scope: "s", kind: "race", name: "doppel", occurrence: 0, inputHash: "h", state: "settled", status: "ok" } as JournalEntry;
  c("a settled race row names the branch it took",
    journalStepRow(1, { ...race, result: { branches: ["eins", "zwei"], value: { index: "eins", value: 1 } } }).winner === "eins");
  c("a failed race row names no winner",
    journalStepRow(2, { ...race, status: "failed", error: { code: "L4000", kind: "scope-fault", message: "no" } }).winner === undefined);

  reset();
  const driven = wf(["start"], { file: RACE });
  let R: string | undefined;
  for (let i = 0; i < 100 && R === undefined; i += 1) { await wait(50); R = startedId(); }
  const rid = R ?? "";
  let open = 0;
  for (let i = 0; i < 100 && open < 2; i += 1) {
    await wait(200);
    const back = await journal(rid).catch(() => undefined);
    open = new Set((back?.records ?? []).flatMap((r) => r.record.kind === "step" && (r.record.entry as JournalEntry).kind === "checkpoint" ? [(r.record.entry as JournalEntry).name] : [])).size;
  }
  c("both racing checkpoints open", open === 2, open);
  await wf(["answer", rid, "/race:doppel#0/b:eins/checkpoint:eins#0"], { by: "smoke", value: '"A"' }).catch(() => undefined);
  const outcome = await Promise.race([driven.then(() => "completed"), wait(15_000).then(() => "still-paused")]);
  c("the answered branch completes the race", outcome === "completed", outcome);
  reset();
  await wf(["journal", rid]);
  c("show names the branch the race took on its row", rendered("/race:doppel#0", "ok, eins won"), lines().filter((l) => l.includes("/race:doppel#0")).join(" | "));
  c("and lists the winning branch's answer as answered", lines().some((l) => l.includes("/checkpoint:eins#0") && l.includes("answered") && !l.includes("not acted on")), lines().filter((l) => l.includes("checkpoint:eins")).join(" | "));
  c("and names on the losing branch's cancelled row the branch that won and the race",
    rendered("/race:doppel#0/b:zwei/checkpoint:zwei#0", "cancelled, eins won /race:doppel#0"), lines().filter((l) => l.includes("checkpoint:zwei")).join(" | "));
  const rows = ((await envelopeOf(["journal", rid]))?.result as { view?: { journal?: Array<{ step?: string; winner?: string; lostRace?: string }> } } | undefined)?.view?.journal ?? [];
  c("show --json carries the winner on the race row and lostRace on every row of the losing branch, and only there",
    rows.some((r) => r.step === "/race:doppel#0" && r.winner === "eins")
      && rows.filter((r) => r.step?.startsWith("/race:doppel#0/b:zwei/")).length > 0
      && rows.filter((r) => r.step?.startsWith("/race:doppel#0/b:zwei/")).every((r) => r.lostRace === "/race:doppel#0")
      && rows.every((r) => r.step?.startsWith("/race:doppel#0/b:zwei/") || r.lostRace === undefined),
    rows);
  // An answer at the losing branch's checkpoint used to read only "that step has already settled".
  const late = await wf(["answer", rid, "/race:doppel#0/b:zwei/checkpoint:zwei#0"], { by: "smoke", value: '"B"' }).then(() => undefined, (e: Error) => e);
  c("an answer at the losing branch's cancelled checkpoint says the race cancelled it and which branch won",
    late?.message === `run ${rid} has no open checkpoint at /race:doppel#0/b:zwei/checkpoint:zwei#0: that step was cancelled because branch eins won the race /race:doppel#0`, late?.message);
  // A run ID nothing records used to read "no step is recorded under that key", and the local
  // answer reported it as an unknown outcome although locating a pause writes nothing.
  const nowhere = await wf(["answer", "run-0123456789abcdef0123456789abcdef", "/checkpoint:approve#0"], { by: "smoke", value: '"yes"' }).then(() => undefined, (e: Error) => e);
  c("an answer to a run ID nothing records is refused TARGET_NOT_FOUND, saying no run is recorded under that ID",
    isCommandFailure(nowhere) && nowhere.code === "TARGET_NOT_FOUND"
      && nowhere.message === "run run-0123456789abcdef0123456789abcdef has no open checkpoint at /checkpoint:approve#0: no run is recorded under that id", nowhere?.message);
  // An amend located nothing either, and the local amend reported that as an unknown outcome too.
  const nowhereAmend = await wf(["amend", "run-0123456789abcdef0123456789abcdef", "/checkpoint:approve#0"], { by: "smoke", value: '"no"' }).then(() => undefined, (e: Error) => e);
  c("an amend of a run ID nothing records is refused TARGET_NOT_FOUND, saying no run is recorded under that ID",
    isCommandFailure(nowhereAmend) && nowhereAmend.code === "TARGET_NOT_FOUND"
      && nowhereAmend.message === "run run-0123456789abcdef0123456789abcdef has no accepted answer to amend at /checkpoint:approve#0: no run is recorded under that id", nowhereAmend?.message);
  const noStep = await wf(["amend", rid, "/checkpoint:nosuch#0"], { by: "smoke", value: '"no"' }).then(() => undefined, (e: Error) => e);
  c("an amend at a step the run does not have is refused TARGET_NOT_FOUND, since nothing was written",
    isCommandFailure(noStep) && noStep.code === "TARGET_NOT_FOUND" && noStep.message.endsWith("no step is recorded under that key"), noStep?.message);

  // Which branch a second, concurrent answer lands in is decided by the broker, so the not-acted-on
  // lines are read from the rows a lost race leaves: one resolved and one cancelled after it
  // accepted an answer.
  const answer = (answerId: string) => ({ answerId, value: answerId, by: "smoke", at: 1 });
  const step = (n: number, key: string, more: { outcome: string; status: string; lostRace?: string; answer: ReturnType<typeof answer> }) => ({ n, kind: "step" as const, step: key, effect: "checkpoint", name: "q", state: "settled" as const, startedAt: 1, ...more });
  reset();
  printRunDetail(SPACE, {
    runId: "run-view", endpoint: EP, spec: { v: 1, run: "run-view", pins: {}, createdAt: 1 } as never,
    journal: [
      step(1, "/race:r#0/b:a/checkpoint:q#0", { outcome: "resolved", status: "ok", answer: answer("won") }),
      step(2, "/race:r#0/b:b/checkpoint:q#0", { outcome: "resolved", status: "ok", lostRace: "/race:r#0", answer: answer("late") }),
      step(3, "/race:r#0/b:c/checkpoint:q#0", { outcome: "cancelled", status: "cancelled", lostRace: "/race:r#0", answer: answer("cut") }),
      { n: 4, kind: "step", step: "/race:r#0", effect: "race", name: "r", state: "settled", outcome: "ok", status: "ok", startedAt: 1, winner: "a" },
    ],
  }, {});
  c("an answer in a losing branch, resolved or cancelled, is listed as not acted on, and the winner's as answered",
    lines().some((l) => l.includes("/b:a/") && l.includes("answered") && !l.includes("not acted on"))
      && lines().some((l) => l.includes("/b:b/") && l.includes("not acted on")) && lines().some((l) => l.includes("/b:c/") && l.includes("not acted on"))
      && captured().includes("It never read a line marked not acted on"),
    lines().filter((l) => l.includes("/race:r#0") || l.includes("acted on")).join(" | "));
}

// ── 6b) an ask addressed outside the run's roster is refused, with the reason, through the command
//
// The fixture used to hand the program a HAND-BUILT handle (`{ agent: "dev#u", persona: "dev" }`)
// so the ask could open a pause with no manager standing. That is a forged identity: a relay is
// submitted to a seat this run never spawned, exactly the class `parallel`/`race` name forgery
// belongs to. The handler now refuses it before any wire work, and this is the command layer's
// half of that: the refusal reaches an operator as the run's recorded failure and its sentence.
//
// The ANSWER verb reaching an open ask attempt is proven where an ask can actually open: over the
// real relay in `bin/smoke/lang-spawn-live.smoke.ts` (a spawned seat, a real manager, the attempt's
// own token), and against the door itself in `implementations/runtime/smoke/mesh-ask.smoke.ts`.
{
  reset();
  // A failing program leaves `start` REJECTING, which is how the verb reports it: the dispatcher
  // above prints what comes out. Caught here so the sentence is the thing under assertion.
  const refused = await wf(["start"], { file: ASKING }).then(() => undefined, (e: Error) => e);
  const aid = startedId() ?? "";
  c("the asking run starts and is named", aid !== "", captured());
  const rec = await record(aid);
  c("a program asking an agent it never spawned fails the run rather than relaying to a forged seat, and the status records why",
    rec?.status?.value.state === "failed" && rec.status.value.failure?.message.includes("is not in this run's roster") === true, rec?.status?.value);
  c("and the reason names the handle and the rule, so an operator knows what to write instead",
    refused !== undefined && refused.message.includes("is not in this run's roster") && refused.message.includes("dev#u"),
    refused?.message?.slice(0, 200));
  const next = `cotal run show ${aid} --local --space ${SPACE} --server '${servers}'`;
  c("the start reports the recorded failure as failed OPERATION_FAILED, exit 5, naming the run and its local read",
    isCommandFailure(refused) && refused.outcome === "failed" && refused.code === "OPERATION_FAILED" && exitCode(refused.outcome, refused.code) === 5
      && refused.message.startsWith(`run ${aid} failed`) && refused.remedy === `read its recorded failure with \`${next}\``,
    refused);
  const [, alias, ...args] = isCommandFailure(refused) && refused.remedy === `read its recorded failure with \`${next}\``
    ? execFileSync("bash", ["-c", `printf '%s\\0' ${next}`], { encoding: "utf8" }).split("\0").slice(0, -1) : [];
  const run = alias && findCommand(registry.all<Command>("command"), alias);
  reset();
  if (run) await runWorkflow(parseCommandArgs(run, args));
  c("the printed journal read retrieves the recorded failure without injected target flags", !!run && captured().includes(aid) && captured().includes("is not in this run's roster"), captured());
}

// A failure with a language code is named by that code's catalog title, not by its recorded text.
{
  reset();
  const NULLED = join(sd, "nulled.cotal.js");
  writeFileSync(NULLED, 'const v = null;\nlog("x", v.x);\n');
  const refused = await wf(["start"], { file: NULLED }).then(() => undefined, (e: Error) => e);
  const nid = startedId() ?? "";
  c("a program reading a field of null fails its local start with L4010 and that code's catalog title",
    isCommandFailure(refused) && refused.code === "OPERATION_FAILED" && refused.message === `run ${nid} failed: L4010 ${CATALOG.L4010}`, refused?.message);
}

// A failure whose message runs over several lines is reported by its first line, as the record keeps
// it whole for `run show` to print line by line.
{
  reset();
  const THROWS = join(sd, "throws.cotal.js");
  writeFileSync(THROWS, 'throw "erste Zeile\\nzweite Zeile"\n');
  const refused = await wf(["start"], { file: THROWS }).then(() => undefined, (e: Error) => e);
  const tid = startedId() ?? "";
  const rec = await record(tid);
  c("a program that throws a two-line message is recorded failed with the whole message",
    rec?.status?.value.state === "failed" && rec.status.value.failure?.message.includes("erste Zeile\nzweite Zeile") === true, rec?.status?.value);
  c("...and its start fails OPERATION_FAILED with only the first line, so no newline reaches the one-line report",
    isCommandFailure(refused) && refused.code === "OPERATION_FAILED" && refused.message.endsWith("erste Zeile") && !refused.message.includes("\n") && !refused.message.includes("zweite"),
    refused?.message);
  reset();
  await wf(["show", tid], { plain: true });
  c("a local read of a failure outside any step points to the driving process, not manager logs",
    captured().includes("zweite Zeile") && captured().includes("check the driving process's output")
      && !captured().includes("cotal service logs stack-manager"), captured());
  await checkTerminalResume(tid, "failed");
}

// ── 6b) a parked run survives its driver dying: a fresh holder's resume attaches and completes ─
//
// The strand measured through the real binary before the repair: every invocation mints its own
// holder, so a resume of a checkpoint-parked run re-minted the pause under it, the plane refused
// ("a token is minted once"), and the interpreter journalled the refusal as the step's own
// failure — ONE resume stranded the run with `failed (L4000)` and a record blaming the program.
// Here the start's driver is simply abandoned (in the real repro the process died), a second
// invocation resumes under its own fresh holder, and the answer arrives after that.
{
  reset();
  // The abandoned driver: superseded by the resume below, its settle append is refused and it
  // reports released — the in-process crash shape, and not this section's claim.
  const orphan = wf(["start"], { file: CHECKPOINT }).catch(() => undefined);
  let C2: string | undefined;
  for (let i = 0; i < 100 && C2 === undefined; i += 1) { await wait(50); C2 = startedId(); }
  const cid = C2 ?? "";
  let open = false;
  for (let i = 0; i < 100 && !open; i += 1) {
    await wait(200);
    const back = await journal(cid).catch(() => undefined);
    for (const r of back?.records ?? []) {
      if (r.record.kind !== "step") continue;
      const e = r.record.entry as JournalEntry;
      if (e.kind === "checkpoint" && e.state === "pending") open = true;
    }
  }
  reset();
  const resumed = wf(["resume", cid], { file: CHECKPOINT });
  // Give the attach time to reach the plane, then grade what it did NOT do: no step settled
  // failed, and the recorded pause still open under its original mint.
  await wait(1_500);
  const back = await journal(cid);
  const failedSteps = back.records.filter((r) => r.record.kind === "step"
    && (r.record.entry as JournalEntry).state !== "pending"
    && (r.record.entry as JournalEntry).status === "failed");
  c("a fresh holder's resume of a parked run strands nothing: no step settles failed", open && failedSteps.length === 0, failedSteps.length);
  const answered = await wf(["answer", cid, "/checkpoint:approve#0"], { by: "smoke", value: '"go"' })
    .then(() => true, (e: Error) => e);
  c("the answer is accepted with no holder supplied: the resolver reads the arming holder off the record, and its receipt names the step and value",
    answered === true && rendered("Step:", "/checkpoint:approve#0") && rendered("Value:", '"go"'), answered === true ? lines().filter((l) => l.includes("Step:") || l.includes("Value:")).join(" | ") : answered);
  const outcome = await Promise.race([resumed.then(() => "completed"), wait(15_000).then(() => "still-paused")]);
  c("and the RESUME completes the run under its own holder", outcome === "completed" && captured().includes(`run ${cid}: completed`), outcome);
  // Bounded like the raced completions above: when every answer is refused, the abandoned driver
  // never resolves, and a suite that awaits it unconditionally HANGS on that defect. On the green
  // path it has already settled (its superseded append reports released).
  await Promise.race([orphan, wait(15_000)]);
  const rec = await record(cid);
  c("the record ends completed, never failed", rec?.status?.value.state === "completed", rec?.status?.value.state);
}

// ── 7) the takeover barrier through the command ──────────────────────────────────────────────
// Two concurrent drives of one run derive the same fencing token and epoch from the same record
// read, so only the holder id can tell them apart; the activation barrier relaxes the exact
// (token, holder, epoch) tuple as one process picking its own run back up. The defect shape is a
// CONSTANT holder id, under which both drives co-activate through that relaxation — and its
// durable signature is two activation records sharing one fencing token. The cell asserts the
// journal invariant rather than which promise lost, because a lost race is a legitimate takeover
// (higher token) while a shared token is impossible by design.
{
  reset();
  await wf(["start"], { file: PURE });
  const runId = startedId()!;
  for (let k = 0; k < 5; k += 1) {
    await interruptedPureRun(runId);
    await Promise.allSettled([
      wf(["resume", runId], { file: PURE }).catch(() => undefined),
      wf(["resume", runId], { file: PURE }).catch(() => undefined),
    ]);
  }
  const back = await journal(runId);
  const tokens = back.records
    .filter((r) => r.record.kind === "activation")
    .map((r) => (r.record as { fencingToken: number }).fencingToken);
  const duplicated = tokens.filter((t, i) => tokens.indexOf(t) !== i);
  c("concurrent drives never co-activate: every activation token is held exactly once", duplicated.length === 0, { tokens, duplicated });
  c("and the concurrent drives did drive: activations advanced past the original", tokens.length > 2, tokens);
}

// ── 9) revoke: the table learns what the admission store already knows ───────────────────────
//
// A revocation is a create-only marker in the admission store, and nothing rewrites the run record
// (SPEC 14.8). The record is written only by a driver, so a driver that dies mid-run leaves
// `running` behind with nothing left to write anything else. `resume` reads the marker and
// refuses; the table read the record alone and listed a revoked run as live for as long as it
// existed, which an operator counting capacity from it counts as capacity.
//
// Driven against a run that is genuinely mid-flight rather than a completed one: the checkpoint
// program holds it open, so the record really does say `running` while these cells read it, and
// the control below is a live `running` row rather than an arranged one.
{
  reset();
  const { rid, open: openPause } = await holdAtCheckpoint();
  c("the run to be revoked is open and held, so the control below reads a live record", openPause && rid !== "", captured());

  const revokeArgs = { endpoint: EP, by: "smoke-operator", reason: "broker outage" };
  const missingId = await wf(["revoke"], revokeArgs).then(() => undefined, (e: unknown) => e);
  c("revoke without an ID asks to add it to the original command",
    isCommandFailure(missingId) && exitCode(missingId.outcome, missingId.code) === 1
      && missingId.remedy?.startsWith("add a run ID after `run revoke` in the original command") === true, missingId);
  reset();
  const refusal = await wf(["revoke", rid], { ...revokeArgs, json: true }).then(() => undefined, (e: unknown) => e);
  c("revoke with --json asks to remove only that flag from the original invocation",
    isCommandFailure(refusal) && exitCode(refusal.outcome, refusal.code) === 1
      && refusal.remedy === "remove --json from the original command and rerun it", refusal);

  // THE CONTROL, and it is what makes the cell after it mean anything: the same run, the same
  // table, one read before the marker exists.
  reset();
  await wf(["ps"]);
  const before = psRow(rid);
  c("ps prints running for the run before it is revoked", stateOf(before) === "running", before);

  reset();
  await wf(["revoke", rid], revokeArgs);
  c("adding the run ID to the original revoke records the supplied revoker and reason",
    captured().includes("revoked by smoke-operator (broker outage)"), captured());
  c("...and says what the table will now show, so the two surfaces cannot drift apart unnoticed",
    captured().includes(`cotal run now lists ${rid} as revoked`), captured());
  c("...and says a revoke does not cancel the run, since work that touches no channel never reads the marker",
    captured().includes("a revoke does not cancel the run: work that touches no channel, such as sleep or log, keeps running until the host driving it stops"), captured());

  reset();
  await wf(["ps"]);
  const after = psRow(rid);
  c("ps prints revoked for it afterwards, whatever the record says",
    stateOf(after) === "admission revoked" && !after.includes("running"), after);
  c("...and names who revoked it and why under the table, as the docs promise",
    lines().some((l) => l.trim() === `${rid}: revoked by smoke-operator (broker outage)`), captured());
  // THE CONTROL for block 10's exit status: every marker on this table was read, so the listing is
  // complete and the command exits 0.
  c("a listing whose every marker was read exits 0", process.exitCode === 0, process.exitCode);
  // An endpoint no run lives under lists nothing and says so, naming the endpoints that hold runs.
  const nosuch = await envelopeOf(["ps"], { endpoint: "nosuch" });
  c("ps --endpoint naming an endpoint no run lives under is empty and warns, naming the endpoint runs are recorded under",
    (nosuch?.result as { items?: unknown[] } | undefined)?.items?.length === 0
      && (nosuch?.warnings ?? []).some((w) => w.code === "ENDPOINT_HAS_NO_RUNS" && w.message === `no run record in this view lives under endpoint nosuch; runs are recorded under ${EP}`),
    nosuch);
  const listedRows = (await envelopeOf(["ps"]))?.result as { items?: RunRowJson[] } | undefined;
  const revokedRow = listedRows?.items?.find((r) => r.runId === rid);
  c("...with the revoker and the reason in the listing's JSON result, since the table's columns carry neither",
    revokedRow?.revoked?.by === "smoke-operator" && revokedRow.revoked.reason === "broker outage", revokedRow ?? listedRows);

  // NO TERMINAL FACT. A revoke must not make a run `failed` or `released`: no host drove it there,
  // the journal owns the facts, and the change above is display.
  const revokedRec = await record(rid);
  c("and the run record is untouched, so no host is credited with an outcome it never wrote",
    revokedRec?.status?.value.state === "running", revokedRec?.status?.value.state);

  // A revoked run takes no answer (SPEC 14.8): its open pause is refused before anything is filed,
  // so the run stays parked where the revoke found it. The held driver ends with the suite.
  reset();
  const answered = await wf(["answer", rid, "/checkpoint:approve#0"], { by: "smoke", value: '"yes"' }).then(() => undefined, (e: Error) => e);
  c("an answer to the revoked run's open checkpoint is refused LIFECYCLE_BLOCKED, naming who revoked it and why",
    isCommandFailure(answered) && answered.code === "LIFECYCLE_BLOCKED" && answered.message.includes("revoked by smoke-operator (broker outage)") && answered.message.endsWith("; no answer was filed"), answered?.message ?? captured());
  const parked: string[] = [];
  for (const r of (await journal(rid)).records) {
    if (r.record.kind !== "step") continue;
    const e = r.record.entry as JournalEntry;
    if (e.kind === "checkpoint") parked.push(e.state);
  }
  c("...and the checkpoint is still open, so the run did not move on",
    parked.length > 0 && parked.every((state) => state === "pending") && (await record(rid))?.status?.value.state === "running", parked);
}

// ── 10) a marker ps could not read: the state column says so, and so does the exit status ─────
//
// A marker this command cannot read says nothing about whether the run was revoked. A row that
// keeps the record's own word and exits 0 shows the `running` #1621 was filed about for a held
// run, and `grep running` counts that run as live, with the caveat on a line neither reader looks
// at. The listing is partial instead, which exits 4.
//
// The marker is written raw once and kept by the store: a version this reader does not know,
// which is what a newer revoker leaves, on a run held open so its record reads `running`.
{
  reset();
  const held = await holdAtCheckpoint();
  const uid = held.rid;
  const heldRec = await record(uid);
  c("the run with an unreadable marker is open and held, so its record reads running",
    held.open && uid !== "" && heldRec?.status?.value.state === "running", heldRec?.status?.value.state);
  await writeMarker(uid, { version: 2, runId: uid, reason: "from a newer revoker", by: "smoke-operator", revokedAt: Date.now() });

  reset();
  const listed = await withStderr(() => wf(["ps"])).then(() => undefined, (e: Error) => e);
  const listedExit = process.exitCode;
  const row = psRow(uid);
  // The name is kept for the mutation fixtures that cite it; the column reads `revocation not checked`.
  c("ps prints unchecked in the STATE column of a held run whose marker it could not read, never its record's running",
    stateOf(row) === "revocation not checked" && !row.includes("running"), row);
  c("...and no stdout line names that run beside running, so `grep running` does not count it as live",
    !lines().some((l) => l.includes(uid) && l.includes("running")), captured());
  // The rendered warning is one sentence for the listing; which run it is, the failed read and the
  // record's own state are in the JSON result and its warning target.
  const unread = await envelopeOf(["ps"]);
  const unreadRow = (unread?.result as { items?: RunRowJson[] } | undefined)?.items?.find((r) => r.runId === uid);
  c("...warns on stderr, and the JSON names that run, the failed read and the record's own state",
    ERRS.some((l) => l.includes("The revocation marker could not be read"))
      && unreadRow?.state === "running" && (unreadRow.revocationUnreadable ?? "").includes("run revocation is malformed")
      && (unread?.warnings ?? []).some((w) => w.code === "REVOCATION_NOT_CHECKED" && w.target?.run === uid),
    { stderr: ERRS, row: unreadRow, warnings: unread?.warnings });
  c("...still lists every other run, so one unreadable marker hides nothing",
    listed === undefined && stateOf(psRow(P)) === "completed", listed ?? psRow(P));
  c("...and exits 4, because the listing is partial", listedExit === 4, listedExit);

  // A marker that cannot be read does not show the run may continue, so its open pause takes no
  // answer either. The held driver ends with the suite.
  reset();
  const unreadAnswer = await wf(["answer", uid, "/checkpoint:approve#0"], { by: "smoke", value: '"yes"' }).then(() => undefined, (e: Error) => e);
  c("an answer to a run whose marker cannot be read is refused LIFECYCLE_BLOCKED and names the unread marker",
    isCommandFailure(unreadAnswer) && unreadAnswer.code === "LIFECYCLE_BLOCKED" && unreadAnswer.message.includes("its revocation marker could not be read (run revocation is malformed)"), unreadAnswer?.message ?? captured());
}

// ── 11) a revoke that names nobody and no reason is refused before it writes ─────────────────
//
// The argument parser hands `--by ""` and `--reason ""` through as empty strings, and a marker
// written from them would carry no revoker and no reason. The marker is permanent, so the run
// grammar refuses them as usage and the writer refuses them again before the create.
{
  reset();
  const endpoint = "revoke-smoke";
  await wf(["start"], { file: PURE, endpoint });
  const eid = startedId() ?? "";
  const refused = await wf(["revoke", eid], { by: "", reason: "" }).then(() => undefined, (e: Error) => e);
  // The run grammar refuses the empty fields before any connection, so the command never reaches
  // the writer. The writer's own refusal is graded on the same fields, against a store that records
  // whether anything was created.
  let created = false;
  const store = { create: async () => { created = true; return 0; } } as unknown as Parameters<typeof revokeRunAdmission>[0];
  const writer = await revokeRunAdmission(store, EP, { version: 1, runId: eid, by: "", reason: "", revokedAt: Date.now() })
    .then(() => undefined, (e: Error) => e);
  c("revoke refuses an empty --by and --reason, naming --by, with no help",
    eid !== "" && isCommandFailure(refused) && refused.code === "USAGE_INVALID" && refused.message === "--by is empty; nothing was written" && refused.selfContained === true
      && writer !== undefined && writer.message.includes("by and reason must be non-empty") && !created,
    { command: refused?.message ?? captured(), writer: writer?.message, created });
  const blankReason = await wf(["revoke", eid], { by: "smoke-operator", reason: "  " }).then(() => undefined, (e: Error) => e);
  c("a blank --reason is refused naming --reason, with the command to run instead",
    isCommandFailure(blankReason) && blankReason.code === "USAGE_INVALID" && blankReason.message === "--reason is empty; nothing was written"
      && blankReason.remedy === `name why it is revoked: \`cotal run revoke ${eid} --local --by <who> --reason <text>\``, blankReason);
  // A run ID nothing admitted used to get its marker written and then a refusal citing the spec,
  // exit 1. It is refused as not found before anything is written, so no marker exists afterwards.
  const unadmitted = "run-0123456789abcdef0123456789abcdef";
  const unknownRevoke = await wf(["revoke", unadmitted], { by: "smoke-operator", reason: "nothing to stop", endpoint }).then(() => undefined, (e: Error) => e);
  const markerAfter = await (async () => {
    const creds = await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint, runId: unadmitted } });
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    try { return await (await new Kvm(nc).open(admissionBucket(SPACE))).get(revocationKey(endpoint, unadmitted)); } finally { await nc.drain().catch(() => {}); }
  })();
  c("a revoke of a run ID nothing admitted is refused TARGET_NOT_FOUND, exit 2, and no marker is written",
    isCommandFailure(unknownRevoke) && unknownRevoke.code === "TARGET_NOT_FOUND"
      && exitCode(unknownRevoke.outcome, unknownRevoke.code) === 2
      && unknownRevoke.message === `run ${unadmitted} has no admission on endpoint ${endpoint}, so there is nothing to revoke; nothing was written`
      && markerAfter === null, { refused: unknownRevoke?.message, markerAfter });

  const remedy = isCommandFailure(unknownRevoke) ? unknownRevoke.remedy : undefined;
  const next = `cotal run list --local --space ${SPACE} --server '${servers}' --endpoint ${endpoint}`;
  const [, alias, ...args] = remedy === `list the recorded runs with \`${next}\``
    ? execFileSync("bash", ["-c", `printf '%s\\0' ${next}`], { encoding: "utf8" }).split("\0").slice(0, -1)
    : [];
  const run = alias && findCommand(registry.all<Command>("command"), alias);
  reset();
  const listed = run && await runWorkflow(parseCommandArgs(run, args)).then(() => true, () => false);
  c("the revoke remedy lists the same broker without a manager and finds the existing completed run",
    listed === true && (process.exitCode ?? 0) === 0 && stateOf(psRow(eid)) === "completed", { remedy, out: captured() });
}

// ── 12) migrate: the check over an edited program, read-only, through the command ────────────
//
// #1529: `migrateRun` existed and nothing could call it — the verb table refused `migrate` as
// usage while `resume --file` named "a migration or a fork" as the remedy for an edited program.
// The verb is READ-ONLY: it runs the check and prints the report, and the commit side
// (`commitMigration`) stays out; the printed report says so itself. Both cases below ride runs
// this suite already drove to shape: an answered checkpoint whose decision the edit keeps (the
// walk accounts for everything, admissible), and one whose decision the edit DROPS (the L5004
// orphan the table exists to refuse).
{
  // THE EXIT SENTINEL FIRST, so a refusal that ends the process is graded rather than taken: every
  // gate in this command rides `process.exit(1)`, and without the swap the suite dies at the first
  // one instead of failing the cell. Armed for the whole block; `console.error` is NOT swapped
  // here, so the suite's own ✗ FAIL lines still reach stderr.
  class Exited extends Error { constructor(readonly code: number | string | null | undefined) { super(`exit ${code}`); } }
  const origExit = process.exit;
  process.exit = (((code?: number | string | null) => { throw new Exited(code); }) as typeof process.exit);
  try {
  // The admissible case first. `holdAtCheckpoint` + an answer leaves a run whose journal holds one
  // recorded decision; the edit is the recorded source verbatim, so every step survives it.
  reset();
  const { rid, open: paused, driven } = await holdAtCheckpoint();
  const answered = await answerCheckpoint(rid);
  const outcome = await Promise.race([driven.then(() => "completed"), wait(15_000).then(() => "held")]);
  c("the run the admissible edit migrates completed with its decision recorded", paused && answered === true && outcome === "completed", { answered: String(answered), outcome });
  // The answer's receipt set its own exit code; the check below reads the migrate's alone.
  process.exitCode = undefined;
  const migrated = await wf(["migrate", rid], { file: CHECKPOINT }).then(() => undefined, (e: Error) => e);
  c("an admissible edit prints the report and exits 0",
    migrated === undefined && process.exitCode === undefined && captured().includes("admissible"),
    { err: migrated instanceof Error ? migrated.message.slice(0, 120) : "", exit: process.exitCode, out: captured().slice(0, 200) });
  c("the report says the walk's count and identifies the unchanged program",
    /accounts for \d+ journal row/.test(captured()) && /program unchanged:.*sha256:[0-9a-f]/.test(captured())
      && captured().includes("already completed (terminal)") && !captured().includes("moves to"), captured());
  c("and the one line that names what a commit would file, and that this filed nothing",
    captured().includes("a commit would file this report") && captured().includes("filed nothing"), captured().split("\n").at(-1) ?? "");
  // THE STORE READS EMPTY: the check decides, it does not file. Read back through the same core
  // reader the migrate smoke uses, under the run-operator credential this suite already holds.
  const filed = await asOperator(rid, async ({ nc }) => listRunMigrations(await new Kvm(nc).open(recordsBucket(SPACE)), EP, rid)).catch(() => undefined);
  c("the migration store holds no record afterward", filed !== undefined && filed.length === 0, filed);

  // The rejection: an edit that drops the RECORDED DECISION. `holdAtCheckpoint` again, answered,
  // then the edit removes the checkpoint line entirely — the orphan is L5004 with the step named.
  const { rid: rid2, open: paused2, driven: driven2 } = await holdAtCheckpoint();
  void paused2;
  await answerCheckpoint(rid2).catch(() => undefined);
  await Promise.race([driven2, wait(15_000)]);
  const DROP = join(sd, "migrate-drop.cotal.js");
  writeFileSync(DROP, 'log("nothing left");\n');
  reset();
  const refused = await wf(["migrate", rid2], { file: DROP }).then(() => undefined, (e: Error) => e);
  const orphanLine = captured().split("\n").find((l) => l.includes("checkpoint:approve")) ?? "";
  c("an edit that orphans a recorded decision prints that step with its code and is not admissible",
    refused === undefined && captured().includes("not admissible") && orphanLine.includes("rejected") && orphanLine.includes("L5004"),
    { exit: process.exitCode, orphanLine, err: refused instanceof Error ? refused.message.slice(0, 120) : "" });
  c("and the exit status is non-zero, because the check refused", process.exitCode === 1, process.exitCode);
  // The check refuses the override by name (below), so the why names it as a commit's decision
  // rather than telling the reader to pass it here.
  c("the refusal's why names the repair the table offers, as a commit's override",
    captured().includes("a migration commit under the --discard-approvals override") && !captured().includes("pass --discard-approvals"),
    captured().split("\n").find((l) => l.includes("actually made")) ?? "");
  const filed2 = await asOperator(rid2, async ({ nc }) => listRunMigrations(await new Kvm(nc).open(recordsBucket(SPACE)), EP, rid2)).catch(() => undefined);
  c("...and the refused check filed nothing either", filed2 !== undefined && filed2.length === 0, filed2);

  // A commit-side override is refused by the early structured grammar before any read.
  reset();
  const override = await withStderr(() => wf(["migrate", rid2], { file: DROP, "discard-approvals": true })).then(() => undefined, (e: Error) => e);
  c("a commit-side override is refused by name",
    isCommandFailure(override) && override.code === "USAGE_INVALID" && override.message.includes("--discard-approvals") && override.message.includes("only checks"),
    override instanceof Error ? override.message.slice(0, 160) : ERRS);

  // Check and resume refuse an unrecorded run and point to an inventory on the same broker.
  const unrecorded = "run-0123456789abcdef0123456789abcdef";
  const endpoint = "check-only";
  const next = `run list --local --space ${SPACE} --server '${servers}' --endpoint ${endpoint}`;
  for (const verb of ["check", "resume"]) {
    const refusal = await wf([verb, unrecorded], { file: CHECKPOINT, endpoint }).then(() => undefined, (e: Error) => e);
    const remedy = isCommandFailure(refusal) ? refusal.remedy : undefined;
    const inventory = /^list the recorded runs with `(?:pnpm )?cotal (.+)`$/.exec(remedy ?? "")?.[1];
    const [, ...args] = inventory === next
      ? execFileSync("bash", ["-c", `printf '%s\\0' ${inventory}`], { encoding: "utf8" }).split("\0").slice(0, -1)
      : [];
    const run = findCommand(registry.all<Command>("command"), "run");
    reset();
    const listed = run && args.length > 0 && await runWorkflow(parseCommandArgs(run, args)).then(() => true, () => false);
    c(`a missing run ${verb} refuses with exit 2 and its remedy lists the same endpoint without a manager`,
      isCommandFailure(refusal) && refusal.code === "TARGET_NOT_FOUND" && exitCode(refusal.outcome, refusal.code) === 2
        && refusal.message === `run ${unrecorded}: no record on endpoint ${endpoint}; a run that was never started cannot be ${verb === "check" ? "checked" : "resumed"}`
        && listed === true && (process.exitCode ?? 0) === 0 && captured().includes("No workflow runs in this authorized record view."),
      { refusal, remedy, out: captured() });
  }
  } finally { process.exit = origExit; }
}

// ── 13) a hosted verb with a raw --creds file is refused by code, naming the run without it ────
{
  // A raw credential connects, but it carries no endpoint-caller triple for the manager call, and
  // the hosted route cannot mint one from it.
  const credsFile = join(root, "observer.creds");
  writeFileSync(credsFile, await mintCreds(auth, newIdentity(), "observer"), { mode: 0o600 });
  for (const positionals of [["journal", "run-0"], ["answer", "run-0", "/checkpoint:x#0"], ["ps"]]) {
    reset();
    const got = await wf(positionals, { local: undefined, creds: credsFile, ...(positionals[0] === "answer" ? { value: '"y"' } : {}) }).then(() => undefined, (e: Error) => e);
    c(`hosted run ${positionals[0]} with a raw --creds file is refused UNSUPPORTED, exit 2, naming the run without --creds`,
      isCommandFailure(got) && got.code === "UNSUPPORTED" && exitCode(got.outcome, got.code) === 2 && /no endpoint-caller triple/.test(got.message) && got.remedy?.startsWith("run it again without --creds") === true,
      got instanceof Error ? got.message : got);
  }
}

// ── 14) batched listing preserves dotted endpoint names and their revocation markers ─────────
{
  const endpoint = "acme.example.runs";
  reset();
  await wf(["start"], { file: PURE, endpoint });
  const rid = startedId() ?? "";
  const detail = (await envelopeOf(["show", rid], { endpoint }))?.result as { view?: RunStatusView } | undefined;
  c("a dotted-endpoint run starts and completes through the command",
    rid !== "" && detail?.view?.endpoint === endpoint && detail.view.status?.state === "completed", detail);
  reset();
  await wf(["show", rid], { endpoint, server: undefined, plain: true, limit: "1" });
  const next = lines().find((line) => line.startsWith("  cotal r show "))?.trim().split(/ {2,}/)[0];
  // These fixture arguments are all single shell words. Parse the printed command without adding
  // the routing flags `wf` normally supplies, then use the real local broker to read the journal.
  const [, alias, ...args] = next?.split(" ") ?? [];
  const run = findCommand(registry.all<Command>("command"), alias);
  const copied = run && await readEnvelope(() => runWorkflow(parseCommandArgs(run, args))).catch((error: Error) => error);
  const copiedView = copied && !(copied instanceof Error) ? (copied.result as { view?: RunStatusView } | undefined)?.view : undefined;
  c("the journal's printed JSON command reads all rows from the same local endpoint without a manager",
    copiedView?.runId === rid && copiedView.endpoint === endpoint
      && copiedView.journal.length === detail?.view?.journal.length, { next, copied });
  const all = (await envelopeOf(["ps"]))?.result as { items?: RunRowJson[] } | undefined;
  const row = all?.items?.find((r) => r.runId === rid);
  c("batched ps reports the dotted endpoint name and the recorded program hash",
    row?.endpoint === endpoint && row.state === "completed" && typeof row.programHash === "string"
      && row.programHash === detail?.view?.programHash, row);
  const filtered = (await envelopeOf(["ps"], { endpoint }))?.result as { items?: RunRowJson[] } | undefined;
  c("ps filters dotted endpoints by their name rather than their wire token",
    filtered?.items?.length === 1 && filtered.items[0]?.runId === rid, filtered);

  const listCommand = `run list --local --space ${SPACE} --server ${shellPath(servers)} --endpoint ${endpoint}`;
  const replaceId = "Then replace only the run ID in the original command";
  for (const [kind, positionals, flags, correction] of [
    ["missing", ["resume"], { file: PURE, timeout: "5m" }, "Then add a run ID after `run resume` in the original command"],
    ["malformed", ["resume", "bad/id"], { file: PURE, timeout: "5m" }, replaceId],
    ["malformed", ["answer", "bad/id", "/checkpoint:a#0"], { by: "operator", value: "true" }, replaceId],
    ["malformed", ["amend", "bad/id", "/checkpoint:a#0"], { by: "operator", value: "true" }, replaceId],
    ["malformed", ["check", "bad/id", PURE], {}, replaceId],
    ["malformed", ["migrate", "bad/id", PURE], { local: undefined }, replaceId],
    ["malformed", ["revoke", "bad/id"], { by: "operator", reason: "review" }, replaceId],
  ] as const) {
    const refusal = await wf([...positionals], { endpoint, ...flags }).then(() => undefined, (e: Error) => e);
    const remedy = isCommandFailure(refusal) ? refusal.remedy : undefined;
    const inventory = /`([^`]+)`/.exec(remedy ?? "")?.[1];
    const [, ...listArgs] = ["cotal", "pnpm cotal"].some((cli) => inventory === `${cli} ${listCommand}`)
      ? execFileSync("bash", ["-c", `printf '%s\\0' ${inventory!.replace(/^.*? run /, "run ")}`], { encoding: "utf8" }).split("\0").slice(0, -1) : [];
    reset();
    const listed = run && listArgs.length > 0 && await runWorkflow(parseCommandArgs(run, listArgs)).then(() => true, () => false);
    c(`a ${kind} local ${positionals[0]} ID refuses with exit 1 and its remedy finds the same endpoint's run without a manager`,
      isCommandFailure(refusal) && refusal.code === "USAGE_INVALID" && exitCode(refusal.outcome, refusal.code) === 1
        && remedy?.endsWith(correction) === true
        && listed === true && (process.exitCode ?? 0) === 0 && stateOf(psRow(rid)) === "completed", { refusal, remedy, out: captured() });
  }

  const mesh = { space: SPACE, server: servers, root, mode: "auth", ts: new Date().toISOString() } as const;
  recordMesh({ ...mesh, server: `nats://127.0.0.1:${await pickFreePort()}` });
  try {
    for (const verb of ["answer", "amend"]) {
      const refusal = await wf([verb, "run-missing", "/checkpoint:approve#0"], { endpoint, by: "operator", value: "true", json: true })
        .then(() => undefined, (e: Error) => e);
      const remedy = isCommandFailure(refusal) ? refusal.remedy : undefined;
      const inventory = /`([^`]+)`/.exec(remedy ?? "")?.[1];
      const [, ...listArgs] = ["cotal", "pnpm cotal"].some((cli) => inventory === `${cli} ${listCommand} --json`)
        ? execFileSync("bash", ["-c", `printf '%s\\0' ${inventory!.replace(/^.*? run /, "run ")}`], { encoding: "utf8" }).split("\0").slice(0, -1) : [];
      reset();
      const listed = run && listArgs.length > 0 ? await readEnvelope(() => runWorkflow(parseCommandArgs(run, listArgs))) : undefined;
      const result = listed?.result as { kind?: string; items?: RunRowJson[] } | undefined;
      c(`a missing local ${verb} run keeps the broker override, endpoint, and JSON output in its remedy`,
        isCommandFailure(refusal) && refusal.code === "TARGET_NOT_FOUND" && exitCode(refusal.outcome, refusal.code) === 2
          && refusal.message.endsWith("no run is recorded under that id") && (process.exitCode ?? 0) === 0
          && result?.kind === "runs" && result.items?.length === 1 && result.items[0]?.runId === rid, { refusal, remedy, listed });
    }
  } finally { recordMesh(mesh); }

  const origin = join(home, "origin");
  mkdirSync(origin);
  recordPreparedSpace({ space: "origin", root: origin, ts: new Date().toISOString() });
  setCurrent("origin");
  try {
    reset();
    await wf(["list"], { endpoint, plain: true });
    const hint = lines().map((line) => line.trim().split(/ {2,}/)[0]).find((line) => line?.includes(" r show <run-id>"));
    const expected = `r show <run-id> --local --endpoint ${endpoint} --space ${SPACE} --server ${shellPath(servers)}`;
    const command = ["cotal", "pnpm cotal"].some((cli) => hint === `${cli} ${expected}`)
      ? hint!.replace(/^.*? r /, "r ").replace("<run-id>", rid) : undefined;
    const [, ...showArgs] = command === undefined ? [] : execFileSync("bash", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" }).split("\0").slice(0, -1);
    const replay = run && command !== undefined
      ? await readEnvelope(() => runWorkflow(parseCommandArgs(run, [...showArgs, "--json"]))).catch((error: Error) => error) : undefined;
    const view = replay && !(replay instanceof Error) ? (replay.result as { view?: RunStatusView } | undefined)?.view : undefined;
    c("the local list's printed show command reads the same journal despite a different selected space",
      view?.runId === rid && view.endpoint === endpoint && view.journal.length === detail?.view?.journal.length, { hint, replay });
  } finally { clearCurrent(); }

  reset();
  await wf(["revoke", rid], { endpoint, by: "smoke-operator", reason: "dotted endpoint control" });
  const revoked = (await envelopeOf(["ps"]))?.result as { items?: RunRowJson[] } | undefined;
  const marker = revoked?.items?.find((r) => r.runId === rid);
  c("batched ps joins a dotted endpoint's revocation without changing its completed state",
    marker?.endpoint === endpoint && marker.state === "completed" && marker.revoked?.by === "smoke-operator"
      && marker.revoked.reason === "dotted endpoint control", marker);
  const revokedFilter = (await envelopeOf(["ps"], { endpoint }))?.result as { items?: RunRowJson[] } | undefined;
  c("the dotted endpoint filter retains the matching revocation marker",
    revokedFilter?.items?.length === 1 && revokedFilter.items[0]?.revoked?.reason === "dotted endpoint control", revokedFilter);

  reset();
  await wf(["start"], { file: PURE, endpoint });
  const unreadId = startedId() ?? "";
  await writeMarker(unreadId, { version: 2, runId: unreadId, by: "smoke-operator", reason: "newer marker", revokedAt: Date.now() }, endpoint);
  reset();
  const unread = await envelopeOf(["ps"], { endpoint });
  const unreadRow = (unread?.result as { items?: RunRowJson[] } | undefined)?.items?.find((r) => r.runId === unreadId);
  c("a malformed dotted-endpoint marker remains an unread revocation and a partial result",
    unreadId !== "" && unreadRow?.endpoint === endpoint && unreadRow.state === "completed"
      && unreadRow.revocationUnreadable?.includes("run revocation is malformed") === true && process.exitCode === 4
      && unread?.warnings?.some((w) => w.code === "REVOCATION_NOT_CHECKED" && w.target?.run === unreadId) === true, unread);
  const other = (await envelopeOf(["ps"], { endpoint: EP }))?.result as { items?: RunRowJson[] } | undefined;
  c("the manager endpoint filter excludes both dotted-endpoint runs",
    !!other?.items?.some((r) => r.runId === P) && other.items.every((r) => r.runId !== rid && r.runId !== unreadId), other);
}

{
  const endpoint = "local-review";
  const step = "/checkpoint:approve#0";
  reset();
  const { rid, open, driven } = await holdAtCheckpoint(endpoint);
  const next = (verb: string) => lines().find((line) => line.startsWith(`  cotal r ${verb} `))?.trim().split(/ {2,}/)[0];
  const copied = (command: string) => {
    // The fixture's only quoted arguments are single shell words with no embedded quotes.
    const words = command.match(/'[^']*'|\S+/g)?.map((word) => word.replace(/^'|'$/g, "")) ?? [];
    const run = findCommand(registry.all<Command>("command"), "r")!;
    return runWorkflow(parseCommandArgs(run, words.slice(2)));
  };
  const route = ` --local --endpoint ${endpoint} --space ${SPACE} --server '${servers}'`;
  await wf(["show", rid], { endpoint, plain: true });
  const answer = next("answer");
  c("the local checkpoint offers an answer with its explicit route and required answerer",
    open && answer === `cotal r answer ${rid} '<step-key>' --value '<json>'${route} --by '<who>'`, answer);
  if (answer !== undefined) await copied(answer.replace("<step-key>", step).replace("<json>", "true").replace("<who>", "reviewer"));
  const outcome = await Promise.race([driven.then(() => "completed"), wait(15_000).then(() => "still-paused")]);
  c("the printed answer settles the checkpoint and the local drive completes",
    outcome === "completed" && captured().includes(`run ${rid}: completed`), captured());
  reset();
  await wf(["amend", rid, step], { endpoint, by: "reviewer", value: "false", plain: true });
  const show = next("show");
  c("the amendment receipt offers a read from the same local route", show === `cotal r show ${rid}${route}`, show);
  reset();
  if (show !== undefined) await copied(show);
  c("the printed show reads the original answer and amendment from that endpoint",
    /^ +Endpoint: +local-review$/m.test(captured()) && lines().some((line) => line.includes(step) && /answered +true +reviewer/.test(line)) &&
      lines().some((line) => line.includes(step) && /amended +false +reviewer/.test(line)), captured());
}

// ── 15) batching preserves record validation, deleted values and failed marker reads ─────────
{
  const endpoint = "batchvalidation";
  reset();
  await wf(["start"], { file: PURE, endpoint });
  const runId = startedId() ?? "";
  const pin = { endpoint, runId, takeoverId: "validation", instanceId: "i".repeat(26), epoch: 1 };
  const creds = await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: pin });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const kv = await openRecordsBucket(nc, SPACE);
    const programKey = recordAtomicKey(RECORD_KINDS.program, [endpoint, runId]);
    const statusKey = recordStatusKey(RECORD_KINDS.run, [endpoint, runId]);
    const program = (await kv.get(programKey))!;
    const status = (await kv.get(statusKey))!;
    const valid = (await envelopeOf(["ps"], { endpoint }))?.result as { items?: RunRowJson[] } | undefined;
    c("the validation fixture is a completed listed run with a readable program",
      valid?.items?.length === 1 && valid.items[0]?.runId === runId && valid.items[0]?.state === "completed" && typeof valid.items[0]?.programHash === "string", valid);
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    await kv.put(programKey, encode({ ...program.json<Record<string, unknown>>(), unexpected: true }));
    const invalidProgram = await wf(["ps"], { endpoint }).then(() => undefined, (e: Error) => e);
    c("batched ps still refuses unknown fields in a stored program", invalidProgram?.message.includes("unknown field") === true, invalidProgram?.message);
    await kv.put(programKey, program.value);

    await kv.put(statusKey, encode({ ...status.json<Record<string, unknown>>(), observedSpecRevision: "invalid" }));
    const invalidStatus = await wf(["ps"], { endpoint }).then(() => undefined, (e: Error) => e);
    c("batched ps still refuses an invalid observed spec revision", invalidStatus?.message.includes("observedSpecRevision") === true, invalidStatus?.message);
    await kv.put(statusKey, status.value);

    await kv.delete(programKey);
    const deletedProgram = await envelopeOf(["ps"], { endpoint }).catch((e: Error) => e);
    const withoutProgram = (!(deletedProgram instanceof Error) ? deletedProgram?.result : undefined) as { items?: RunRowJson[] } | undefined;
    c("batched ps treats a deleted program as absent instead of decoding its tombstone",
      withoutProgram?.items?.length === 1 && withoutProgram.items[0]?.runId === runId && withoutProgram.items[0]?.programHash === undefined,
      deletedProgram instanceof Error ? deletedProgram.message : withoutProgram);
    await kv.put(programKey, program.value);

    await kv.delete(statusKey);
    const deletedStatus = await envelopeOf(["ps"], { endpoint }).catch((e: Error) => e);
    const withoutStatus = (!(deletedStatus instanceof Error) ? deletedStatus?.result : undefined) as { items?: RunRowJson[] } | undefined;
    c("batched ps retains a spec whose status was deleted without inventing a state",
      withoutStatus?.items?.length === 1 && withoutStatus.items[0]?.runId === runId && withoutStatus.items[0]?.state === undefined,
      deletedStatus instanceof Error ? deletedStatus.message : withoutStatus);
    await kv.put(statusKey, status.value);
  } finally { await nc.drain().catch(() => nc.close()); }

  // Records the list does not read. More than one page of them must not add a list request, so the
  // request count is the same before and after they are written.
  const goals = 1025;
  const goalReader = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint, takeoverId: "batch-goals" } }), tls: false }), maxReconnectAttempts: 0 });
  try {
    const planes = { nc: goalReader, js: jetstream(goalReader), jsm: await jetstreamManager(goalReader), kv: await openRecordsBucket(goalReader, SPACE), space: SPACE };
    const count = async (): Promise<{ rows: number; runId?: string; requests: number }> => {
      const before = goalReader.stats().outMsgs;
      const rows = await cotalLangRunHost.list(planes, { endpoint });
      return { rows: rows.length, runId: rows[0]?.runId, requests: goalReader.stats().outMsgs - before };
    };
    const first = await count();
    const writer = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "goal-writer", { goalWriter: { endpoint } }), tls: false }), maxReconnectAttempts: 0 });
    try {
      const kv = await openRecordsBucket(writer, SPACE);
      for (let i = 0; i < goals; i++) await kv.put(`goal.${endpoint}.o.a.u.g${i}.spec`, new TextEncoder().encode("x"));
    } finally { await writer.drain().catch(() => writer.close()); }
    const second = await count();
    c(`a list beside ${goals} records of another family keeps its one row and the same request count`,
      first.rows === 1 && first.runId === runId && second.rows === 1 && second.runId === runId && second.requests === first.requests,
      { before: first, after: second });
  } finally { await goalReader.drain().catch(() => goalReader.close()); }

  const listCreds = await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: EP, takeoverId: "batch-list" } });
  const reader = await connect({ servers, ...standaloneConnectOpts({ creds: listCreds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const planes = { nc: reader, js: jetstream(reader), jsm: await jetstreamManager(reader), kv: await openRecordsBucket(reader, SPACE), space: SPACE };
    const before = reader.stats().outMsgs;
    const rows = await cotalLangRunHost.list(planes, {});
    const requests = reader.stats().outMsgs - before;
    c("batched listing uses fewer requests than run rows with the existing revocation controls",
      rows.length > 5 && requests < rows.length, { rows: rows.length, requests });
  } finally { await reader.drain().catch(() => reader.close()); }

  // A named-run read has the same point-read access as an older issuer's list credential, but
  // lacks the batch grant introduced in 0.149.0. The broker, not a mock, refuses that publish.
  await asOperator(P, async ({ nc }) => {
    const planes = { nc, js: jetstream(nc), jsm: await jetstreamManager(nc), kv: await openRecordsBucket(nc, SPACE), space: SPACE };
    c("CONTROL: the credential without the batch grant can still read the recorded run",
      (await readRunRecord(planes.kv, EP, P))?.status?.value.state === "completed");
    const denied = await cotalLangRunHost.list(planes, {}).then(() => undefined, (e: unknown) => e);
    c("a denied batched list is a failed precondition instead of an internal broker error",
      denied instanceof EpEnvelopeError && denied.code === "failed-precondition", String(denied));
    c("the refusal names the missing grant, auth-service upgrade and responsible operator",
      denied instanceof Error && denied.message.includes(`$JS.API.DIRECT.GET.KV_${recordsBucket(SPACE)}`)
        && denied.message.includes("space operator") && denied.message.includes("auth service to 0.149.0 or later")
        && denied.message.includes("Upgrading only the manager"), String(denied));
  });

  await checkAnswerRetryAfterCrash();

  // Remove only this fixture's admission store, after all tests that drive a run have ended.
  const teardown = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid() }), tls: false }), maxReconnectAttempts: 0 });
  try { await (await jetstreamManager(teardown)).streams.delete(`KV_${admissionBucket(SPACE)}`); }
  finally { await teardown.drain().catch(() => teardown.close()); }
  reset();
  const unavailable = await envelopeOf(["ps"], { endpoint }).catch((e: Error) => e);
  const unavailableRows = (!(unavailable instanceof Error) ? unavailable?.result : undefined) as { items?: RunRowJson[] } | undefined;
  c("an unavailable admission store leaves listed rows explicitly unread and exits partial",
    unavailableRows?.items?.length === 1 && typeof unavailableRows.items[0]?.revocationUnreadable === "string" && process.exitCode === 4,
    unavailable instanceof Error ? unavailable.message : unavailableRows);
}

// ── 16) a list that draws no reply, and a name that is not an endpoint, on an open mesh ────────
{
  const openSpace = "wfjopen";
  const openPort = await pickFreePort();
  const openDir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}wfjopen-`));
  const openServers = `nats://127.0.0.1:${openPort}`;
  writeFileSync(join(openDir, "server.conf"), openServerConfig({ transport: { kind: "plaintext" }, port: openPort, storeDir: join(openDir, "js") }));
  const openBroker = spawn("nats-server", ["-c", join(openDir, "server.conf")], { stdio: "ignore" });
  teardownOnSignal(openBroker, openDir);
  const openRoot = mkdtempSync(join(tmpdir(), "cotal-wfjopen-root-"));
  mkdirSync(join(openRoot, ".cotal"), { recursive: true });
  let openUp = false;
  for (let i = 0; i < 60 && !openUp; i += 1) {
    openUp = await isReachable(openServers).catch(() => false);
    if (!openUp) await wait(100);
  }
  c("the open mesh for the list cells answers", openUp, openServers);
  if (openUp) {
    await setupSpaceStreams({ servers: openServers, space: openSpace });
    recordMesh({ space: openSpace, server: openServers, root: openRoot, mode: "open", ts: new Date().toISOString() });
    const instance = mintLifecycleUid();
    const fixture = await connect({ servers: openServers, ...standaloneConnectOpts({ tls: false }), maxReconnectAttempts: 0 });
    // A list reaches run-ps only after a live registry row and a describe whose cluster is in the
    // store. This double answers describe and stays silent on run-ps. The command then waits out its
    // own launch deadline, so the suite runs that wait once.
    const input = { type: "object", additionalProperties: false, properties: {
      endpoint: { type: "string", minLength: 1 },
      page: { type: "object", additionalProperties: false, properties: { limit: { type: "integer" }, cursor: { type: "string" } } },
    } };
    const output = { type: "array" };
    const cluster = buildClusterArtifacts(buildClusterDocument("ai.cotal.list", 1, [
      { name: "run-ps", targeted: false, capability: "manager.read", input, output },
    ]));
    const inputClosure = singleDocumentClosure(input);
    const outputClosure = singleDocumentClosure(output);
    await ensureContractStore(await jetstreamManager(fixture), openSpace);
    const store = await contractStoreContext(fixture, openSpace);
    for (const artifact of [input, inputClosure.manifest, output, outputClosure.manifest, cluster.document, cluster.manifest])
      await publishContractArtifact(store, contractArtifactCanonicalBytes(artifact));
    const records = await openRecordsBucket(fixture, openSpace);
    const spec = await records.create(recordSpecKey(RECORD_KINDS.svc, ["manager", instance]), new TextEncoder().encode(JSON.stringify({
      endpoint: "manager", owner: "open", clusterDigests: [cluster.closureDigest], protocol: { v: 1 },
    })));
    await records.create(recordStatusKey(RECORD_KINDS.svc, ["manager", instance]), new TextEncoder().encode(JSON.stringify({
      epoch: 1, state: "ready", observedSpecRevision: spec,
    })));
    const seen: string[] = [];
    let late = false;
    const sub = fixture.subscribe(`cotal.${openSpace}.ep.>`);
    const answering = (async () => {
      for await (const msg of sub) {
        const parsed = parseEpSubject(msg.subject);
        if (parsed?.plane !== "request") continue;
        seen.push(parsed.command);
        if (parsed.command !== "describe") continue;
        const req = JSON.parse(new TextDecoder().decode(msg.data)) as { id?: unknown };
        if (late && seen.filter((command) => command === "describe").length > 1) continue;
        if (late) await wait(7_000);
        fixture.publish(deriveReplySubject(openSpace, parsed, { instanceId: instance, epoch: 1 }), new TextEncoder().encode(JSON.stringify({
          v: 1, id: req.id, ok: true,
          data: { public: true, descriptor: { endpoint: "manager", owner: "open", clusters: [{ digest: cluster.closureDigest, commands: ["run-ps"] }] } },
        })));
        if (!late) continue;
        // The reads after this answer then get none until the command's own time is over.
        await fixture.flush();
        openBroker.kill("SIGSTOP");
        setTimeout(() => openBroker.kill("SIGCONT"), 4_000);
      }
    })();
    await fixture.flush();
    const flags = { server: openServers, space: openSpace, endpoint: "manager" };
    const listed = async (values: Record<string, string | boolean | undefined>) => {
      reset();
      return wf(["ps"], { ...flags, local: undefined, ...values }).then(() => undefined, (e: unknown) => e);
    };
    const pageOf = (remedy: unknown, output = "") => typeof remedy === "string"
      && remedy.includes("`cotal run --page --on <instance>")
      && remedy.includes(`--space ${openSpace}`) && remedy.includes(`--server '${openServers}'`) && remedy.includes("--endpoint manager")
      && (output === "" ? !remedy.includes(" --json") && !remedy.includes(" --plain") : remedy.includes(output) && !remedy.includes(" --plain"));
    const plain = await listed({});
    c("a list that draws no reply goes through the command, publishes run-ps, and names a page with the caller's space, server and endpoint",
      isCommandFailure(plain) && plain.code === "OPERATION_FAILED" && pageOf(plain.remedy)
      && seen.filter((command) => command === "run-ps").length === 1 && seen.includes("describe"),
      { seen, remedy: isCommandFailure(plain) ? plain.remedy : plain });
    const json = await listed({ json: true });
    c("a --json list that draws no reply names a page that keeps --json",
      isCommandFailure(json) && json.code === "OPERATION_FAILED" && pageOf(json.remedy, " --json"),
      isCommandFailure(json) ? json.remedy : json);
    const text = await listed({ plain: true });
    c("a --plain list that draws no reply names a page that does not keep --plain",
      isCommandFailure(text) && text.code === "OPERATION_FAILED" && pageOf(text.remedy),
      isCommandFailure(text) ? text.remedy : text);
    const already = await listed({ page: true, on: instance });
    c("a page that draws no reply does not name the page form again",
      isCommandFailure(already) && already.code === "OPERATION_FAILED" && already.remedy === "a read changes nothing, so it is safe to run again"
      && seen.filter((command) => command === "run-ps").length === 4,
      { seen, remedy: isCommandFailure(already) ? already.remedy : already });
    late = true;
    seen.length = 0;
    const unread = await listed({ json: true });
    late = false;
    c("a manager that answers so late that its contract cannot be read any more fails the verb by name, and nothing was sent",
      isCommandFailure(unread) && unread.outcome === "failed" && unread.code === "OPERATION_FAILED"
      && unread.message === "the manager's contract could not be read within 10 seconds, so the request was not sent"
      && unread.remedy === "nothing changed, so it is safe to run the same command again"
      && !seen.includes("run-ps"), { seen, unread: isCommandFailure(unread) ? { message: unread.message, native: unread.native } : String(unread) });
    await wait(1_500);
    const malformed = await envelopeOf(["ps"], { server: openServers, space: openSpace, endpoint: "not_dns" });
    c("a name that is not DNS-shaped lists nothing and says the view holds no run record",
      (malformed?.result as { items?: unknown[] } | undefined)?.items?.length === 0
      && (malformed?.warnings ?? []).some((w) => w.code === "ENDPOINT_HAS_NO_RUNS" && w.message === "no run record in this view lives under endpoint not_dns; it holds no run record under any endpoint"),
      malformed);
    sub.unsubscribe();
    await fixture.drain().catch(() => fixture.close());
    await answering.catch(() => undefined);
  }
  try { openBroker.kill("SIGKILL"); } catch { /* already gone */ }
  rmSync(openDir, { recursive: true, force: true });
  rmSync(openRoot, { recursive: true, force: true });
}

async function checkAnswerRetryAfterCrash(): Promise<void> {
  reset();
  const { rid, open, driven } = await holdAtCheckpoint();
  if (!open) throw new Error("checkpoint did not open for the answer retry");
  const crash = join(sd, "crash-after-answer.mjs");
  const commit = join(sd, "filed-answer.json");
  // Stop the first CLI after the broker acknowledges the create and before control returns to
  // the command to present the token. All record and settle operations reach the real broker.
  writeFileSync(crash, `
import { writeFileSync } from "node:fs";
import { Kvm } from ${JSON.stringify(import.meta.resolve("@nats-io/kv"))};
const open = Kvm.prototype.open;
Kvm.prototype.open = async function (...args) {
  const kv = await open.apply(this, args);
  const put = kv.put.bind(kv);
  kv.put = async (key, bytes, opts) => {
    const revision = await put(key, bytes, opts);
    if (key.startsWith("answer.") && opts?.previousSeq === 0) {
      writeFileSync(${JSON.stringify(commit)}, JSON.stringify({ key, revision, ...JSON.parse(Buffer.from(bytes).toString()) }));
      process.kill(process.pid, "SIGKILL");
    }
    return revision;
  };
  return kv;
};
`);
  const runAnswer = (nodeArgs: string[] = []) => new Promise<{ code: string | number | undefined; signal: string | undefined; output: string }>((resolve) => {
    execFile(process.execPath, [...nodeArgs, join(import.meta.dirname, "../../../bin/dist/cotal.js"),
      "run", "answer", rid, "/checkpoint:approve#0", "--local", "--space", SPACE, "--by", "david", "--value", '{"ship":true}', "--json"], {
      cwd: root, timeout: 60_000, env: { ...process.env, HOME: home, DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1" },
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? undefined, signal: error?.signal ?? undefined, output: stdout + stderr }));
  });
  const stopped = await runAnswer(["--import", crash]);
  if (stopped.signal !== "SIGKILL") throw new Error(`answer was not interrupted after filing: ${JSON.stringify(stopped)}`);
  const filed = JSON.parse(readFileSync(commit, "utf8")) as { token: string; key: string; revision: number; answerId: string; at: number };
  const afterCrash = await asOperator(rid, async ({ nc }) => {
    const kv = await openRecordsBucket(nc, SPACE);
    return { entry: await kv.get(filed.key), status: await readCheckpointStatus(kv, { endpoint: EP, token: filed.token }) };
  });
  c("an interrupted answer leaves a durable record and a waiting checkpoint",
    afterCrash.entry?.revision === filed.revision && afterCrash.status?.value.state === "waiting", afterCrash.status);
  const retry = await runAnswer();
  const completed = retry.code === undefined && retry.signal === undefined &&
    await Promise.race([driven.then(() => captured().includes(`run ${rid}: completed`)), wait(15_000).then(() => false)]);
  c("retrying the same CLI answer after interruption resumes the run", completed && retry.output.includes(filed.answerId), retry);
  const stored = await asOperator(rid, async ({ nc }) => (await openRecordsBucket(nc, SPACE)).get(filed.key));
  c("the CLI retry preserves the original record and time",
    stored?.revision === filed.revision && JSON.parse(new TextDecoder().decode(stored.value)).at === filed.at);
}

// The sentinel: a skipped block above would exit green while running fewer cells than the suite
// declares, and a count is the only reader that can see that.
const DECLARED = 189;
if (ok + fail !== DECLARED) {
  fail += 1;
  console.error(`  ✗ FAIL: the suite declares ${DECLARED} cells but ran ${ok + fail - 1}`);
}

console.log = origLog;
console.log(`run-command: ${ok} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
