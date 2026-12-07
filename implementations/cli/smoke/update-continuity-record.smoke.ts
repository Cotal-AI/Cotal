/** An automatic update that the Manager continuity check refuses records that refusal, and says it is waiting for agents only when agents are the reason. */
import "./update-isolation.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CommandFailure, homeCotalDir, recordUpdateCompletion, recordUpdateDeferral, recordUpdateReplacement } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { executeUpdate, updateRuntime, type UpdateRuntime } from "../src/commands/update.js";

const { check, finish } = createSuite();

const AGENTS = "waiting for agents to stop";
const STEP = "running-manager-continuity-check";
const PREFIX = "running manager continuity check refused: ";
type Throw = "legacy" | Error;
type Attempt = { failures?: number; deferred?: string; result?: string; next?: number; refusal?: { step: string; detail: string } };

const attemptPath = () => join(homeCotalDir(), "update-attempt.json");
const readAttempt = (): Attempt => JSON.parse(readFileSync(attemptPath(), "utf8"));

/** The registry check for the self route holds a new release for an hour, so the cell records that the release was seen two hours ago. */
function releaseSeenLongAgo(): void {
  mkdirSync(homeCotalDir(), { recursive: true, mode: 0o700 });
  const now = Date.now();
  writeFileSync(join(homeCotalDir(), "update-check.json"), `${JSON.stringify({ v: 1, latest: "0.13.2", attemptedAt: now, checkedAt: now, firstSeenAt: now - 2 * 3_600_000 })}\n`);
}

/** One automatic update attempt through the real executeUpdate, with the continuity check answering `outcome`. */
async function attempt(route: "self" | "reconcile", outcome: Throw | "none"): Promise<{ code: number; err: string[]; before: number; record: Attempt }> {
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
    return { code, err, before, record: readAttempt() };
  } finally {
    if (previous === undefined) delete process.env.COTAL_AUTO_UPDATE;
    else process.env.COTAL_AUTO_UPDATE = previous;
  }
}

const sixtySeconds = (a: Attempt, before: number) => typeof a.next === "number" && a.next - before >= 55_000 && a.next - before <= 65_000;
const refusedWith = (a: Attempt, detail: string) => a.deferred === `${PREFIX}${detail}` && a.result === `${PREFIX}${detail}`
  && JSON.stringify(a.refusal) === JSON.stringify({ step: STEP, detail });

const routes = [["self", "the update --self route (upgradeAndReconcile)"], ["reconcile", "the plain update route (admitReconciliation)"]] as const;
for (const [route, label] of routes) {
  rmSync(attemptPath(), { force: true });

  const plain = await attempt(route, new Error("status did not answer"));
  check(`${label}: a plain error from the check exits 1`, plain.code === 1, plain.code);
  check(`${label}: a plain error is recorded as the refused step with its reason`, refusedWith(plain.record, "status did not answer"), plain.record);
  check(`${label}: a plain error does not say agents`, !JSON.stringify(plain.record).includes("agents"), plain.record);
  check(`${label}: a plain error counts no failure and retries in about a minute`, plain.record.failures === 0 && sixtySeconds(plain.record, plain.before), plain.record);
  check(`${label}: the terminal line is unchanged`, plain.err.some(line => line.includes("✗ running manager continuity check: status did not answer")), plain.err);

  const other = await attempt(route, new CommandFailure("refused", "PERMISSION_DENIED", "signed in, but the exchange was refused", { remedy: "name one with --on <instanceId>" }));
  check(`${label}: a classified refusal with another code is recorded as the refused step`, other.code === 1 && refusedWith(other.record, "signed in, but the exchange was refused"), other.record);
  check(`${label}: the record carries the message and not the remedy`, !JSON.stringify(other.record).includes("--on"), other.record);

  const path = await attempt(route, new Error("/home/alice/.config/cotal is owned by another account\nsecond line"));
  check(`${label}: a path in the reason is redacted and the lines are joined`, refusedWith(path.record, "<config path> is owned by another account second line") && !JSON.stringify(path.record).includes("alice"), path.record);

  const longReason = await attempt(route, new Error("x".repeat(900)));
  check(`${label}: the reason is cut to 500 characters`, longReason.record.refusal?.detail.length === 500, longReason.record.refusal?.detail.length);

  const legacy = await attempt(route, "legacy");
  check(`${label}: a real legacy custody verdict still waits for agents`, legacy.code === 1 && legacy.record.deferred === AGENTS && legacy.record.result === AGENTS && sixtySeconds(legacy.record, legacy.before), legacy.record);
  check(`${label}: a later attempt that waits for agents carries no refusal from the earlier one`, legacy.record.refusal === undefined, legacy.record);

  const again = await attempt(route, new Error("status did not answer"));
  const cleared = await attempt(route, "legacy");
  check(`${label}: a refusal then a legacy verdict leaves only the legacy record`, refusedWith(again.record, "status did not answer") && cleared.record.deferred === AGENTS && cleared.record.refusal === undefined, [again.record, cleared.record]);
}

// The restart admission that is waiting for the service is the third branch of the same catch and does not change.
{
  rmSync(attemptPath(), { force: true });
  const pending = new CommandFailure("refused", "LIFECYCLE_BLOCKED", "a restart is pending", { native: { code: "GENERATION_PENDING" }, remedy: "Restart the background service when its agents are idle." });
  const result = await attempt("self", pending);
  check("a pending generation keeps its remedy as the deferral and exits 0", result.code === 0 && result.record.deferred === "Restart the background service when its agents are idle." && result.record.result === result.record.deferred, result);
  check("a pending generation records no refusal and no failure", result.record.refusal === undefined && result.record.failures === 0, result.record);
}

// A refusal describes one attempt. Whatever the next writer records, a success, a replacement, another step's deferral or a later release, it is gone.
// The replacement and deferral writers act only for an automatic attempt, so the variable stays set while they run.
process.env.COTAL_AUTO_UPDATE = "1";
try {
  const refused = async () => {
    rmSync(attemptPath(), { force: true });
    const result = await attempt("self", new Error("status did not answer"));
    check("the refusal is recorded before the next writer runs", refusedWith(result.record, "status did not answer"), result.record);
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
