/**
 * Observation only, on unchanged delivery relaunch source: three fresh stacks, one ungraceful
 * delivery exit each, and every charged attempt until readiness, cap exit, or 180 s.
 *
 * Predictions written before the run:
 * OBS delivery_lease_cap expected_trial: trial=1 planned_lease_age_ms=0 expected=lease_conflicts_then_replacement
 * OBS delivery_lease_cap expected_trial: trial=2 planned_lease_age_ms=7000 expected=lease_conflicts_then_replacement
 * OBS delivery_lease_cap expected_trial: trial=3 planned_lease_age_ms=13000 expected=fewer_than_5_attempts_then_replacement
 *
 * Every trial prints even when its prediction misses. No replacement is killed and no credential is
 * changed. Needs `nats-server` on PATH. Run: pnpm smoke:foreground-delivery-lease-cap-observation
 */
import { readFileSync } from "node:fs";
import { CotalEndpoint, deliveryLeaseHolderFor, LEASE_TTL_MS, mintCreds, newIdentity } from "@cotal-ai/core";
import { getSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { emitSentinel, privateUserHome } from "@cotal-ai/smoke-kit";
import { killRecorded, processLive, sleep, stackFixture, until, type Stack } from "./_auth-member-stack.js";
import { readRelaunchRecord, relaunchRecordPath, type RelaunchAttempt } from "../src/lib/stack-relaunch-record.js";
import { serviceDefinitionStore } from "../src/lib/service-definitions.js";
import { serviceLogPath } from "../src/lib/service-process.js";

privateUserHome();
process.env.DO_NOT_TRACK = "1";

const stacks = stackFixture("delivery-lease-cap-observation");
const WAIT_STACK_START_MS = 120_000;
const WAIT_FRESH_LEASE_MS = 35_000;
const WAIT_PLANNED_AGE_MS = 15_000;
const WAIT_INITIAL_EXIT_MS = 10_000;
const WAIT_OUTCOME_MS = 180_000;
const WAIT_READER_START_MS = 15_000;
const POLL_MS = 50;
const plannedAges = [0, 7_000, 13_000] as const;
const suiteStartedAt = Date.now();
const elapsed = () => Date.now() - suiteStartedAt;
const observation = (name: string, value: string) => console.log(`OBS delivery_lease_cap ${name}: ${value} elapsed_ms=${elapsed()}`);

for (const [index, plannedLeaseAgeMs] of plannedAges.entries()) {
  const expected = index === 2 ? "fewer_than_5_attempts_then_replacement" : "lease_conflicts_then_replacement";
  observation("expected_trial", `trial=${index + 1} planned_lease_age_ms=${plannedLeaseAgeMs} expected=${expected}`);
}

const attemptsOf = (stack: Stack, instanceId: string): RelaunchAttempt[] => {
  const read = readRelaunchRecord(relaunchRecordPath(stack.mesh, stack.space, "delivery"), instanceId);
  return read.kind === "record" ? read.record.attempts : [];
};

const serviceLog = (stack: Stack, instanceId: string): string => {
  const path = stack.underHome(() => serviceLogPath(stack.space, instanceId));
  if (!path) return "";
  try { return readFileSync(path, "utf8"); } catch { return ""; }
};

const refusalLines = (text: string): string[] => text.split("\n").map((line) => line.trim().replace(/\s+/g, " "))
  .filter((line) => /^✗ delivery:/.test(line)).map((line) => line.slice(0, 500));

const refusalFor = (lines: readonly string[], attempt: number, state: string | undefined, fallback: string | undefined): string => {
  if (state === "running") return "none-ready";
  if (lines[attempt]) return lines[attempt]!;
  if (attempt === lines.length) return "no-refusal-line-for-ready-attempt";
  return fallback ?? "not-observed";
};

interface AttemptEvidence {
  firstObservedAt: number;
  lastObservedAt: number;
  state: string;
  exit: string;
  refusal: string;
  leaseRevision: number | "none";
  leaseHolder: string;
  leaseRenewedAt: number | "none";
  leaseObservedAt: number;
}

type LeaseEntry = { info: { holder: string; since: number }; revision: number } | undefined;

const updateEvidence = async (stack: Stack, instanceId: string, attempts: readonly RelaunchAttempt[],
  readLease: () => Promise<LeaseEntry>, evidence: Map<string, AttemptEvidence>): Promise<void> => {
  const current = stack.members("stack-delivery").find((row) => row.instanceId === instanceId);
  const lease = await readLease(), now = Date.now();
  for (let attempt = 0; attempt < attempts.length; attempt++) {
    const charged = attempts[attempt]!, key = `${attempt}:${charged.launchRequestId ?? "no-launch"}`;
    const currentAttempt = charged.launchRequestId !== null && current?.launchRequestId === charged.launchRequestId ? current : undefined;
    const prior = evidence.get(key);
    if (!currentAttempt && prior) continue;
    evidence.set(key, {
      firstObservedAt: prior?.firstObservedAt ?? now,
      lastObservedAt: now,
      state: charged.launchRequestId === null ? "no-launch" : currentAttempt?.state ?? "not-current",
      exit: currentAttempt ? `${currentAttempt.exit?.code ?? "none"}:${currentAttempt.exit?.signal ?? "none"}` : "none:none",
      refusal: prior?.refusal ?? "pending-own-output",
      leaseRevision: lease?.revision ?? "none",
      leaseHolder: lease?.info.holder ?? "none",
      leaseRenewedAt: lease?.info.since ?? "none",
      leaseObservedAt: now,
    });
  }
};

async function runTrial(trial: number, plannedLeaseAgeMs: number): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  const trialStartedAt = Date.now();
  let inducedExits = 0, attempts = 0;
  let replacementReady = false, capLine = false;
  let holdExit = "running", attemptTimes = "none", originalExpiry = 0;
  let leaseReader: CotalEndpoint | undefined;
  const trialObs = (name: string, value: string) => observation(name, `trial=${trial} ${value} trial_elapsed_ms=${Date.now() - trialStartedAt}`);
  try {
    const stackStart = Date.now();
    const stack = await stacks.open(`single-crash-${trial}`, owned, "full");
    trialObs("stack_start_wait", `reached=yes bound_ms=${WAIT_STACK_START_MS} wait_ms=${Date.now() - stackStart}`);
    stack.observe();
    const initial = stack.running("stack-delivery")[0];
    if (!initial?.process) throw new Error("initial delivery process was not recorded running");
    const initialProcess = initial.process;
    const baselineIds = new Set(stack.occurrences().filter((row) => row.definition === "stack-delivery").map((row) => row.launchRequestId));
    const logBaseline = serviceLog(stack, initial.instanceId);
    trialObs("baseline", `launch_id=${initial.launchRequestId} process=${initialProcess.pid}:${initialProcess.token} occurrence_count=${baselineIds.size}`);
    if (attemptsOf(stack, initial.instanceId).length !== 0) throw new Error("delivery relaunch record was not empty before the induced exit");

    const store = workspaceSecretStore(stack.mesh), auth = await getSpaceAuth(store, stack.space);
    if (!auth) throw new Error("space auth was not available");
    const definition = stack.underHome(() => serviceDefinitionStore(stack.space).read("stack-delivery"));
    const launch = definition?.record.value.launch;
    const credentialPath = launch?.type === "adapter" && typeof launch.options.creds === "string" ? launch.options.creds : undefined;
    if (!credentialPath) throw new Error("delivery definition named no credential path");
    const deliveryCreds = readFileSync(credentialPath, "utf8"), deliveryHolder = deliveryLeaseHolderFor(deliveryCreds);
    const id = newIdentity(), readerCreds = await mintCreds(auth, id, "supervisor");
    leaseReader = new CotalEndpoint({ space: stack.space, servers: stack.server, creds: readerCreds,
      card: { id: id.id, name: `lease-observer-${trial}`, kind: "endpoint" }, channels: [], consume: false,
      watchChannels: false, watchPresence: false, registerPresence: false });
    leaseReader.on("error", () => {});
    const readerStart = Date.now();
    let readerTimer: ReturnType<typeof setTimeout> | undefined;
    const readerStarted = await Promise.race([leaseReader.start().then(() => true), new Promise<false>((resolve) => {
      readerTimer = setTimeout(() => resolve(false), WAIT_READER_START_MS);
    })]);
    if (readerTimer) clearTimeout(readerTimer);
    trialObs("lease_reader_start_wait", `reached=${readerStarted ? "yes" : "no"} bound_ms=${WAIT_READER_START_MS} wait_ms=${Date.now() - readerStart}`);
    if (!readerStarted) throw new Error("lease reader start hit its bound");
    const activeReader = leaseReader;
    const leaseEntry = () => activeReader.readDeliveryLeaseEntry(0);

    const first = await leaseEntry();
    if (!first || first.info.holder !== deliveryHolder) throw new Error("initial delivery lease did not belong to the recorded delivery credential");
    let renewed: Awaited<ReturnType<typeof leaseEntry>> = undefined;
    const renewedInBound = await until(async () => {
      const current = await leaseEntry();
      if (current && current.revision > first.revision && current.info.holder === deliveryHolder) renewed = current;
      return renewed !== undefined;
    }, WAIT_FRESH_LEASE_MS);
    trialObs("fresh_lease_wait", `reached=${renewedInBound ? "yes" : "no"} bound_ms=${WAIT_FRESH_LEASE_MS}`);
    if (!renewedInBound || !renewed) throw new Error("fresh delivery lease renewal was not observed");
    const originalRenewal = renewed;

    const ageReached = await until(async () => {
      const current = await leaseEntry();
      if (!current || current.revision !== originalRenewal.revision) return false;
      return Date.now() - current.info.since >= plannedLeaseAgeMs;
    }, WAIT_PLANNED_AGE_MS);
    trialObs("planned_lease_age_wait", `reached=${ageReached ? "yes" : "no"} bound_ms=${WAIT_PLANNED_AGE_MS} planned_age_ms=${plannedLeaseAgeMs}`);
    const crashLease = await leaseEntry();
    if (!ageReached || !crashLease || crashLease.revision !== originalRenewal.revision) throw new Error("lease changed before the planned crash age");
    const crashLeaseInfo = crashLease.info;
    originalExpiry = crashLeaseInfo.since + LEASE_TTL_MS;
    trialObs("original_lease", `revision=${crashLease.revision} holder=${crashLeaseInfo.holder} renewed_at=${crashLeaseInfo.since} expiry_at=${originalExpiry} crash_relative_expiry_ms=${Date.now() - originalExpiry}`);

    if (!killRecorded(initialProcess)) throw new Error("initial delivery process could not be killed");
    inducedExits = 1;
    const initialGone = await until(() => !processLive(initialProcess), WAIT_INITIAL_EXIT_MS);
    trialObs("initial_exit_wait", `reached=${initialGone ? "yes" : "no"} bound_ms=${WAIT_INITIAL_EXIT_MS}`);
    if (!initialGone) throw new Error("initial delivery process was not proven gone");

    const evidence = new Map<string, AttemptEvidence>();
    const outcomeDeadline = Date.now() + WAIT_OUTCOME_MS;
    while (Date.now() < outcomeDeadline) {
      stack.observe();
      const durable = attemptsOf(stack, initial.instanceId), current = stack.members("stack-delivery").find((row) => row.instanceId === initial.instanceId);
      attempts = durable.length;
      await updateEvidence(stack, initial.instanceId, durable, leaseEntry, evidence);
      const ready = current?.adapterReadiness;
      replacementReady = current?.process !== undefined && current.launchRequestId !== initial.launchRequestId && processLive(current.process)
        && ready?.process.pid === current.process.pid && ready.process.token === current.process.token;
      if (replacementReady || stack.state.exited) break;
      await sleep(POLL_MS);
    }
    trialObs("outcome_wait", `reached=${replacementReady || stack.state.exited ? "yes" : "no"} bound_ms=${WAIT_OUTCOME_MS}`);
    stack.observe();
    const durable = attemptsOf(stack, initial.instanceId);
    const appendedLog = serviceLog(stack, initial.instanceId);
    const ownRefusals = refusalLines(appendedLog.startsWith(logBaseline) ? appendedLog.slice(logBaseline.length) : appendedLog);
    attempts = durable.length;
    attemptTimes = durable.length ? durable.map((row) => `${row.launchRequestId ?? "no-launch"}@${Date.parse(row.at) - trialStartedAt}`).join(",") : "none";
    for (let attempt = 0; attempt < durable.length; attempt++) {
      const charged = durable[attempt]!, key = `${attempt}:${charged.launchRequestId ?? "no-launch"}`, seen = evidence.get(key);
      const leaseExpiry = typeof seen?.leaseRenewedAt === "number" ? seen.leaseRenewedAt + LEASE_TTL_MS : "none";
      const refusal = refusalFor(ownRefusals, attempt, seen?.state, seen?.refusal);
      trialObs("attempt", `attempt=${attempt + 1} launch_id=${charged.launchRequestId ?? "none"} charged_at=${Date.parse(charged.at)} charged_relative_original_expiry_ms=${Date.parse(charged.at) - originalExpiry} state=${seen?.state ?? "not-observed"} exit=${seen?.exit ?? "none:none"} refusal=${JSON.stringify(refusal)} first_observed_relative_expiry_ms=${seen ? seen.firstObservedAt - originalExpiry : "none"} last_observed_relative_expiry_ms=${seen ? seen.lastObservedAt - originalExpiry : "none"} lease_revision=${seen?.leaseRevision ?? "none"} lease_holder=${seen?.leaseHolder ?? "none"} lease_renewed_at=${seen?.leaseRenewedAt ?? "none"} lease_expiry_at=${leaseExpiry} lease_observed_relative_original_expiry_ms=${seen ? seen.leaseObservedAt - originalExpiry : "none"}`);
    }
    const unseen = stack.occurrences().filter((row) => row.definition === "stack-delivery" && !baselineIds.has(row.launchRequestId));
    trialObs("launch_occurrences", `count=${unseen.length} ids=${unseen.map((row) => row.launchRequestId).join(",") || "none"}`);
    holdExit = stack.state.exited ? String(stack.state.code ?? "none") : "running";
    capLine = /The delivery daemon stopped \d+ times? in \d+ minutes? and was not started again\./.test(stack.io.err);
  } catch (error) {
    trialObs("harness", `error=${error instanceof Error ? error.name : "non-error"} reason=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
  } finally {
    trialObs("trial", `planned_lease_age_ms=${plannedLeaseAgeMs} induced_exits=${inducedExits} attempts=${attempts} replacement_ready=${replacementReady ? "yes" : "no"} hold_exit=${holdExit} cap_line=${capLine ? "yes" : "no"} original_expiry_at=${originalExpiry || "none"} attempt_times_ms=${attemptTimes}`);
    await leaseReader?.stop().catch(() => undefined);
    await owned.close?.();
  }
}

for (const [index, age] of plannedAges.entries()) await runTrial(index + 1, age);
stacks.finish();
emitSentinel({ cells: plannedAges.length, passed: plannedAges.length, failed: 0 });
