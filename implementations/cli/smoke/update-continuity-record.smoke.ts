/** An automatic update that the Manager continuity check refuses records that refusal, and says it is waiting for agents only when agents are the reason. */
import "./update-isolation.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandFailure, homeCotalDir, recordUpdateCompletion, recordUpdateDeferral, recordUpdateReplacement } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { executeUpdate, updateRuntime, type UpdateRuntime } from "../src/commands/update.js";

const { check, finish } = createSuite();

const AGENTS = "waiting for agents to stop";
const STEP = "running-manager-continuity-check";
const SENTENCE = "running manager continuity check refused; see update-attempt.log for the detail";
type Throw = "legacy" | Error;
type Attempt = { failures?: number; deferred?: string; result?: string; next?: number; refusal?: { step: string; code?: string; detail?: unknown } };

const attemptPath = () => join(homeCotalDir(), "update-attempt.json");
const readAttempt = (): Attempt => JSON.parse(readFileSync(attemptPath(), "utf8"));

/** The registry check for the self route holds a new release for an hour, so the cell records that the release was seen two hours ago. */
function releaseSeenLongAgo(): void {
  mkdirSync(homeCotalDir(), { recursive: true, mode: 0o700 });
  const now = Date.now();
  writeFileSync(join(homeCotalDir(), "update-check.json"), `${JSON.stringify({ v: 1, latest: "0.13.2", attemptedAt: now, checkedAt: now, firstSeenAt: now - 2 * 3_600_000 })}\n`);
}

/** One automatic update attempt through the real executeUpdate, with the continuity check answering `outcome`. */
async function attempt(route: "self" | "reconcile", outcome: Throw | "none"): Promise<{ code: number; err: string[]; before: number; after: number; record: Attempt }> {
  const err: string[] = [];
  const previous = process.env.COTAL_AUTO_UPDATE;
  process.env.COTAL_AUTO_UPDATE = "1";
  releaseSeenLongAgo();
  const rt: UpdateRuntime = {
    ...updateRuntime,
    env: { COTAL_AUTO_UPDATE: "1" },
    version: () => "0.13.1",
    checkout: () => false,
    isCurrent: () => false,
    canDeferConnectorBootstrap: () => false,
    preflightReplacement: async () => {},
    reportRunningManager: async () => {
      if (outcome === "legacy") return "legacy";
      if (outcome === "none") return "none";
      throw outcome;
    },
    reconcile: async () => {},
    refreshConnectors: async () => {}, refreshClients: async () => [],
    extensions: () => [],
    claimUpdatePass: () => () => {},
    npm: args => {
      if (args[0] !== "view") throw new Error(`an update that the continuity check refuses never installs: ${args.join(" ")}`);
      return { status: 0, stdout: JSON.stringify("0.13.2"), stderr: "" };
    },
    out: () => {},
    err: text => { err.push(text); },
  };
  const before = Date.now();
  try {
    const code = await executeUpdate(route === "self", rt);
    const record = readAttempt();
    return { code, err, before, after: Date.now(), record };
  } finally {
    if (previous === undefined) delete process.env.COTAL_AUTO_UPDATE;
    else process.env.COTAL_AUTO_UPDATE = previous;
  }
}

/** The retry time is set sixty seconds after a clock read made while the attempt ran, so it lies between sixty seconds after the clock read before the
 *  attempt and sixty seconds after the clock read after it. A slow machine moves both ends and the check still holds. */
const sixtySeconds = (a: Attempt, window: { before: number; after: number }) => typeof a.next === "number" && a.next >= window.before + 60_000 && a.next <= window.after + 60_000;
/** The record names the step in words and points to the log. It carries no free text from the error: the field is the step and, when the error had one, its code. */
const refusedWith = (a: Attempt, code?: string) => a.deferred === SENTENCE && a.result === SENTENCE && JSON.stringify(a.refusal) === JSON.stringify(code === undefined ? { step: STEP } : { step: STEP, code });
/** Nothing the error said is anywhere in the record. */
const carriesNoText = (a: Attempt, ...words: string[]) => words.every(word => !JSON.stringify(a).includes(word));

const routes = [["self", "the update --self route (upgradeAndReconcile)"], ["reconcile", "the plain update route (admitReconciliation)"]] as const;
for (const [route, label] of routes) {
  rmSync(attemptPath(), { force: true });

  const plain = await attempt(route, new Error("status did not answer"));
  check(`${label}: a plain error from the check exits 1`, plain.code === 1, plain.code);
  check(`${label}: a plain error is recorded as the refused step and points to the log`, refusedWith(plain.record), plain.record);
  check(`${label}: a plain error puts none of its words in the record`, carriesNoText(plain.record, "status did not answer"), plain.record);
  check(`${label}: a plain error does not say agents`, !JSON.stringify(plain.record).includes("agents"), plain.record);
  check(`${label}: a plain error counts no failure and retries in about a minute`, plain.record.failures === 0 && sixtySeconds(plain.record, plain), plain.record);
  check(`${label}: the terminal line is unchanged`, plain.err.some(line => line.includes("✗ running manager continuity check: status did not answer")), plain.err);

  const other = await attempt(route, new CommandFailure("refused", "PERMISSION_DENIED", "signed in, but the exchange was refused", { remedy: "name one with --on <instanceId>" }));
  check(`${label}: a classified refusal is recorded as the refused step with its code`, other.code === 1 && refusedWith(other.record, "PERMISSION_DENIED"), other.record);
  check(`${label}: the record carries neither the message nor the remedy`, carriesNoText(other.record, "--on", "exchange was refused"), other.record);

  const path = await attempt(route, new Error("/home/alice/.config/cotal is owned by another account; password=hunter2\nsecond line"));
  check(`${label}: a path, an owner and a credential in the error never reach the record`, refusedWith(path.record) && carriesNoText(path.record, "alice", "owned by another account", "hunter2"), path.record);

  const longReason = await attempt(route, new Error("x".repeat(900)));
  check(`${label}: a long error leaves a record of the same size as a short one`, refusedWith(longReason.record) && JSON.stringify(longReason.record).length < 400, JSON.stringify(longReason.record).length);

  const legacy = await attempt(route, "legacy");
  check(`${label}: a real legacy custody verdict still waits for agents`, legacy.code === 1 && legacy.record.deferred === AGENTS && legacy.record.result === AGENTS && sixtySeconds(legacy.record, legacy), legacy.record);
  check(`${label}: a later attempt that waits for agents carries no refusal from the earlier one`, legacy.record.refusal === undefined, legacy.record);

  const again = await attempt(route, new Error("status did not answer"));
  const cleared = await attempt(route, "legacy");
  check(`${label}: a refusal then a legacy verdict leaves only the legacy record`, refusedWith(again.record) && cleared.record.deferred === AGENTS && cleared.record.refusal === undefined, [again.record, cleared.record]);
}

// The code is read from the typed errors that carry one, and from nothing else: a plain error has none, and a code is never taken from its words.
{
  rmSync(attemptPath(), { force: true });
  const connect = Object.assign(new Error("exchange refused for owner u_abc"), { code: "AUTH_REQUIRED" });
  const typed = await attempt("self", new CommandFailure("failed", "OPERATION_FAILED", "manager status request failed"));
  check("a classified failure records its code and none of its words", refusedWith(typed.record, "OPERATION_FAILED") && carriesNoText(typed.record, "manager status request"), typed.record);
  const lookalike = await attempt("self", new Error("PERMISSION_DENIED: the exchange was refused"));
  check("a code named in the words of a plain error is not a code", refusedWith(lookalike.record) && carriesNoText(lookalike.record, "PERMISSION_DENIED"), lookalike.record);
  const bare = await attempt("self", connect);
  check("a plain error that has a string code property is not trusted for it: only the typed errors count", refusedWith(bare.record), bare.record);
}

// The restart admission that is waiting for the service is the third branch of the same catch and does not change.
{
  rmSync(attemptPath(), { force: true });
  const pending = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "a restart is pending", { native: { code: "GENERATION_PENDING" }, remedy: "Restart the background service when its agents are idle." });
  const result = await attempt("self", pending);
  check("a pending generation keeps its remedy as the deferral and exits 0", result.code === 0 && result.record.deferred === "Restart the background service when its agents are idle." && result.record.result === result.record.deferred, result);
  check("a pending generation records no refusal and no failure", result.record.refusal === undefined && result.record.failures === 0, result.record);
}

// On Linux and macOS the update is staged: its Manager check runs inside the pre-install step, and that step was never false about agents, so it is
// left exactly as it was: the older writer, the cleaned detail, and no refusal field.
async function stagedAttempt(manager: () => Promise<"none" | "legacy">): Promise<{ code: number; err: string[]; events: string[]; before: number; after: number; record: Attempt }> {
  rmSync(attemptPath(), { force: true });
  const previous = process.env.COTAL_AUTO_UPDATE;
  process.env.COTAL_AUTO_UPDATE = "1";
  releaseSeenLongAgo();
  const err: string[] = [], events: string[] = [];
  // The route reserves npm's global root before it stages anything, so it gets a root inside the suite's own folder and a stub for the reservation.
  const globalRoot = join(process.env.XDG_CONFIG_HOME ?? tmpdir(), "staged-cell", "node_modules");
  mkdirSync(globalRoot, { recursive: true, mode: 0o700 });
  const staged: UpdateRuntime = {
    ...updateRuntime,
    env: { COTAL_AUTO_UPDATE: "1" },
    version: () => "0.13.1",
    checkout: () => false,
    isCurrent: () => false,
    canDeferConnectorBootstrap: () => false,
    preflightReplacement: async () => {},
    prepareExecution: async () => { events.push("prepare-execution"); return { entry: join(globalRoot, "cotal-ai/dist/cotal.js"), journal: join(globalRoot, "execution.json"), async preflight() { events.push("preflight"); }, verify() {}, restore() {}, publish() {}, discard() { events.push("discard"); } }; },
    installPrefix: () => undefined,
    claimGlobalUpdate: () => () => {},
    globalVersion: () => undefined,
    reportRunningManager: manager,
    reconcile: async () => {}, refreshConnectors: async () => {}, refreshClients: async () => [],
    extensions: () => [],
    claimUpdatePass: () => () => {},
    npm: args => ({ status: 0, stdout: args[0] === "view" ? JSON.stringify("0.13.2") : globalRoot, stderr: "" }),
    out: () => {},
    err: text => { err.push(text); },
  };
  const before = Date.now();
  try {
    const code = await executeUpdate(true, staged);
    const record = readAttempt();
    return { code, err, events, before, after: Date.now(), record };
  } finally {
    if (previous === undefined) delete process.env.COTAL_AUTO_UPDATE;
    else process.env.COTAL_AUTO_UPDATE = previous;
  }
}
const reachedItsCheck = (events: string[]) => ["prepare-execution", "preflight", "discard"].every((event, index) => events[index] === event) && events.length === 3;

{
  const { code, err, events, before, after, record } = await stagedAttempt(async () => { throw new Error("status did not answer at /home/alice/.config/cotal"); });
  const text = "staged pre-install check refused: status did not answer at <config path>";
  check("the staged route reaches its own check: it prepares, preflights, then discards the copy it did not publish", reachedItsCheck(events), events);
  check("the staged route exits 1 at its own check", code === 1 && err.some(line => line.startsWith("staged pre-install check refused:")), [code, err]);
  check("the staged route keeps the record it had: the cleaned detail and no refusal field", record.deferred === text && record.result === text && record.refusal === undefined, record);
  check("the staged route counts no failure and retries in about a minute", record.failures === 0 && sixtySeconds(record, { before, after }), record);
  check("the staged route keeps its terminal line", err.some(line => line.startsWith("staged pre-install check refused: status did not answer at /home/alice/.config/cotal; no installed packages were replaced")), err);
}

// The text main writes for a reason with nothing in it to clean, character for character, and nothing else in the record.
{
  const { record } = await stagedAttempt(async () => { throw new Error("status did not answer"); });
  check("the staged route writes main's text for a plain reason, character for character", record.deferred === "staged pre-install check refused: status did not answer" && record.result === record.deferred, record);
  check("the staged route's record has no other key than main's", JSON.stringify(Object.keys(record).sort()) === JSON.stringify(["deferred", "failures", "next", "result", "version"]), Object.keys(record));
}

{
  const { code, err, events, before, after, record } = await stagedAttempt(async () => "legacy");
  const text = "staged pre-install check refused: running Manager requires a restart that cannot preserve its agents";
  check("the staged route reaches its own check for a running-agents verdict", reachedItsCheck(events), events);
  check("a running-agents verdict exits 1 with its terminal line", code === 1 && err.some(line => line.startsWith("staged pre-install check refused: running Manager requires a restart that cannot preserve its agents; no installed packages were replaced")), [code, err]);
  check("a running-agents verdict keeps today's record: the older writer's text and no refusal field", record.deferred === text && record.result === text && record.refusal === undefined, record);
  check("a running-agents verdict counts no failure and retries in about a minute", record.failures === 0 && sixtySeconds(record, { before, after }), record);
}

// A refusal describes one attempt. Whatever the next writer records, a success, a replacement, another step's deferral or a later release, it is gone.
// The replacement and deferral writers act only for an automatic attempt, so the variable stays set while they run.
process.env.COTAL_AUTO_UPDATE = "1";
try {
  const refused = async () => {
    rmSync(attemptPath(), { force: true });
    const result = await attempt("self", new Error("status did not answer"));
    check("the refusal is recorded before the next writer runs", refusedWith(result.record), result.record);
  };
  const gone = (name: string) => check(`${name} leaves no refusal and no deferral behind`, readAttempt().refusal === undefined && readAttempt().deferred === undefined, readAttempt());

  await refused();
  recordUpdateCompletion("0.13.2", "updated to 0.13.2", true);
  gone("a successful update");

  await refused();
  recordUpdateReplacement("0.13.2");
  gone("an update that starts replacing the package");

  await refused();
  recordUpdateDeferral("0.13.2", "waiting for registry access", true);
  const other = readAttempt();
  check("another step's deferral is recorded with its own text and no refusal", other.deferred === "waiting for registry access" && other.refusal === undefined, other);

  await refused();
  recordUpdateDeferral("0.13.3", "waiting for registry access", true);
  const later = readAttempt();
  check("a later release starts from no refusal and no failures", later.refusal === undefined && later.failures === 0, later);
} finally { delete process.env.COTAL_AUTO_UPDATE; }

finish();
