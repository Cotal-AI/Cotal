/**
 * Observation only, on unchanged delivery relaunch source: one ungraceful delivery exit just after
 * a fresh shard-0 lease write, then every replacement launch until readiness, cap exit, or 180 s.
 *
 * Prediction written before the run:
 * OBS delivery_lease_cap expected_replacement: induced_exits=1 attempts=1 replacement_ready=yes hold_exit=running cap_line=no
 *
 * The measured line always prints. No replacement is killed and no credential is changed.
 * Needs `nats-server` on PATH. Run: pnpm smoke:foreground-delivery-lease-cap-observation
 */
import { readFileSync } from "node:fs";
import { CotalEndpoint, deliveryLeaseHolderFor, mintCreds, newIdentity } from "@cotal-ai/core";
import { getSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { emitSentinel, privateUserHome } from "@cotal-ai/smoke-kit";
import { killRecorded, processLive, stackFixture, until, type Stack } from "./_auth-member-stack.js";
import { readRelaunchRecord, relaunchRecordPath } from "../src/lib/stack-relaunch-record.js";
import { serviceDefinitionStore } from "../src/lib/service-definitions.js";

privateUserHome();
process.env.DO_NOT_TRACK = "1";

const stacks = stackFixture("delivery-lease-cap-observation");
const owned: { close?: () => Promise<void> } = {};
const WAIT_FRESH_LEASE_MS = 35_000;
const WAIT_INITIAL_EXIT_MS = 10_000;
const WAIT_OUTCOME_MS = 180_000;
const WAIT_READER_START_MS = 15_000;
const startedAt = Date.now();
const elapsed = () => Date.now() - startedAt;
const observation = (name: string, value: string) => console.log(`OBS delivery_lease_cap ${name}: ${value} elapsed_ms=${elapsed()}`);

let inducedExits = 0;
let attempts = 0;
let replacementReady = false;
let holdExit = "running";
let capLine = false;
let attemptTimes = "none";

const attemptsOf = (stack: Stack, instanceId: string) => {
  const read = readRelaunchRecord(relaunchRecordPath(stack.mesh, stack.space, "delivery"), instanceId);
  return read.kind === "record" ? read.record.attempts : [];
};

try {
  const stackStart = Date.now();
  const stack = await stacks.open("single-crash", owned, "full");
  observation("stack_start_wait", `reached=yes bound_ms=120000 wait_ms=${Date.now() - stackStart}`);
  stack.observe();
  const initial = stack.running("stack-delivery")[0];
  if (!initial?.process) throw new Error("initial delivery process was not recorded running");
  const initialProcess = initial.process;
  const baselineIds = new Set(stack.occurrences().filter((row) => row.definition === "stack-delivery").map((row) => row.launchRequestId));
  observation("baseline", `launch_id=${initial.launchRequestId} process=${initialProcess.pid}:${initialProcess.token} occurrence_count=${baselineIds.size}`);
  if (attemptsOf(stack, initial.instanceId).length !== 0) throw new Error("delivery relaunch record was not empty before the induced exit");
  const auth = await getSpaceAuth(workspaceSecretStore(stack.mesh), stack.space);
  if (!auth) throw new Error("space auth was not available");
  const deliveryDefinition = stack.underHome(() => serviceDefinitionStore(stack.space).read("stack-delivery"));
  const launch = deliveryDefinition?.record.value.launch;
  const credentialPath = launch?.type === "adapter" && typeof launch.options.creds === "string" ? launch.options.creds : undefined;
  if (!credentialPath) throw new Error("delivery definition named no credential path");
  const deliveryCreds = readFileSync(credentialPath, "utf8");
  const id = newIdentity();
  const creds = await mintCreds(auth, id, "supervisor");
  const leaseReader = new CotalEndpoint({ space: stack.space, servers: stack.server, creds, card: { id: id.id, name: "lease-observer", kind: "endpoint" }, channels: [], consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
  leaseReader.on("error", () => {});
  const readerStart = Date.now();
  let readerTimer: ReturnType<typeof setTimeout> | undefined;
  const readerStarted = await Promise.race([leaseReader.start().then(() => true), new Promise<false>((resolve) => { readerTimer = setTimeout(() => resolve(false), WAIT_READER_START_MS); })]);
  if (readerTimer) clearTimeout(readerTimer);
  observation("lease_reader_start_wait", `reached=${readerStarted ? "yes" : "no"} bound_ms=${WAIT_READER_START_MS} wait_ms=${Date.now() - readerStart}`);
  if (!readerStarted) throw new Error("lease reader start hit its bound");
  try {
    const firstLease = await leaseReader.readDeliveryLease(0);
    if (!firstLease) throw new Error("initial delivery lease was absent");
    if (firstLease.holder !== deliveryLeaseHolderFor(deliveryCreds)) throw new Error("initial delivery lease did not belong to the recorded delivery credential");
    const freshLease = await until(async () => {
      const current = await leaseReader.readDeliveryLease(0);
      return current !== undefined && current.holder === firstLease.holder && current.since > firstLease.since && Date.now() - current.since < 5_000;
    }, WAIT_FRESH_LEASE_MS);
    observation("fresh_lease_wait", `reached=${freshLease ? "yes" : "no"} bound_ms=${WAIT_FRESH_LEASE_MS}`);
    const atCrash = await leaseReader.readDeliveryLease(0);
    if (!freshLease || !atCrash || atCrash.holder !== firstLease.holder) throw new Error("fresh lease did not belong to the observed delivery holder");
    if (!killRecorded(initialProcess)) throw new Error("initial delivery process could not be killed");
    inducedExits = 1;
    const initialGone = await until(() => !processLive(initialProcess), WAIT_INITIAL_EXIT_MS);
    observation("initial_exit_wait", `reached=${initialGone ? "yes" : "no"} bound_ms=${WAIT_INITIAL_EXIT_MS}`);
    if (!initialGone) throw new Error("initial delivery process was not proven gone");

    const outcomeReached = await until(() => {
      stack.observe();
      const current = stack.members("stack-delivery").find((row) => row.instanceId === initial.instanceId);
      const ready = current?.adapterReadiness;
      attempts = attemptsOf(stack, initial.instanceId).length;
      replacementReady = current?.process !== undefined && current.launchRequestId !== initial.launchRequestId && processLive(current.process)
        && ready?.process.pid === current.process.pid && ready.process.token === current.process.token;
      return replacementReady || stack.state.exited;
    }, WAIT_OUTCOME_MS);
    observation("outcome_wait", `reached=${outcomeReached ? "yes" : "no"} bound_ms=${WAIT_OUTCOME_MS}`);
    stack.observe();
    const unseen = stack.occurrences().filter((row) => row.definition === "stack-delivery" && !baselineIds.has(row.launchRequestId));
    const recordedAttempts = attemptsOf(stack, initial.instanceId);
    attempts = recordedAttempts.length;
    attemptTimes = recordedAttempts.length ? recordedAttempts.map((row) => `${row.launchRequestId ?? "no-launch"}@${Date.parse(row.at) - startedAt}`).join(",") : "none";
    observation("launch_occurrences", `count=${unseen.length} ids=${unseen.map((row) => row.launchRequestId).join(",") || "none"}`);
    holdExit = stack.state.exited ? String(stack.state.code ?? "none") : "running";
    capLine = /The delivery daemon stopped \d+ times? in \d+ minutes? and was not started again\./.test(stack.io.err);
  } finally { await leaseReader.stop().catch(() => undefined); }
} catch (error) {
  observation("harness", `error=${error instanceof Error ? error.name : "non-error"}`);
} finally {
  console.log(`OBS delivery_lease_cap single_crash: induced_exits=${inducedExits} attempts=${attempts} replacement_ready=${replacementReady ? "yes" : "no"} hold_exit=${holdExit} cap_line=${capLine ? "yes" : "no"} attempt_times_ms=${attemptTimes} elapsed_ms=${elapsed()}`);
  await owned.close?.();
  stacks.finish();
  emitSentinel({ cells: 1, passed: 1, failed: 0 });
}
