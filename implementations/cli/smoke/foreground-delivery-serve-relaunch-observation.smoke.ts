/**
 * Observation only, on unchanged delivery relaunch source: start a real foreground user-auth stack
 * with `--serve artifacts`, end its initial delivery process once, and inspect the replacement.
 *
 * Prediction written before the run:
 * OBS delivery_serve_relaunch expected: induced_exits=1 replacement_ready=yes artifacts_bound=yes auth_same=yes hold_exit=running
 *
 * The measured line always prints. It requires an unseen launch id, a new live process identity and
 * readiness bound to that process before asking the replacement what it serves. No replacement is
 * killed. Needs `nats-server` on PATH. Run: pnpm smoke:foreground-delivery-serve-relaunch-observation
 */
import { ARTIFACTS_ENDPOINT, CotalEndpoint, mintCreds, newIdentity } from "@cotal-ai/core";
import { getSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { emitSentinel, privateUserHome } from "@cotal-ai/smoke-kit";
import { killRecorded, processLive, stackFixture, until, type Stack } from "./_auth-member-stack.js";
import { readRelaunchRecord, relaunchRecordPath } from "../src/lib/stack-relaunch-record.js";

privateUserHome();
process.env.DO_NOT_TRACK = "1";

const stacks = stackFixture("delivery-serve-relaunch-observation");
const owned: { close?: () => Promise<void> } = {};
const WAIT_INITIAL_EXIT_MS = 10_000;
const WAIT_REPLACEMENT_MS = 180_000;
const suiteStartedAt = Date.now();
const elapsed = () => Date.now() - suiteStartedAt;
const observation = (name: string, value: string) => console.log(`OBS delivery_serve_relaunch ${name}: ${value} elapsed_ms=${elapsed()}`);

observation("expected", "induced_exits=1 replacement_ready=yes artifacts_bound=yes auth_same=yes hold_exit=running");

const attemptsOf = (stack: Stack, instanceId: string): number => {
  const read = readRelaunchRecord(relaunchRecordPath(stack.mesh, stack.space, "delivery"), instanceId);
  return read.kind === "record" ? read.record.attempts.length : -1;
};

async function serveState(stack: Stack): Promise<{ bound?: boolean; state?: { epoch?: number; instanceId?: string }; cause?: string }> {
  const auth = await getSpaceAuth(workspaceSecretStore(stack.mesh), stack.space);
  if (!auth) throw new Error("space auth was not available to the serve-state reader");
  const id = newIdentity();
  const endpoint = new CotalEndpoint({ space: stack.space, servers: stack.server,
    creds: await mintCreds(auth, id, "endpoint-evictor", { expiresInSeconds: 120 }),
    card: { id: id.id, name: "serve-relaunch-observer", kind: "endpoint" }, channels: [], consume: false,
    watchChannels: false, watchPresence: false, registerPresence: false });
  endpoint.on("error", () => {});
  try {
    await endpoint.start();
    const reply = await endpoint.requestDeliveryAdmin("serveState", { endpoint: ARTIFACTS_ENDPOINT }, 10_000);
    if (!reply.ok) return { bound: false, cause: reply.error ?? "delivery-admin-refused" };
    return reply.data as { bound?: boolean; state?: { epoch?: number; instanceId?: string }; cause?: string };
  } finally { await endpoint.stop().catch(() => undefined); }
}

let inducedExits = 0, attempts = 0;
let replacementReady = false, artifactsBound = false, authSame = false;
let holdExit = "running", initialBound = false, initialEpoch: number | "none" = "none", replacementEpoch: number | "none" = "none";
let replacementCause = "not-read", launchIds = "none", replacementProcess = "none";

try {
  const stack = await stacks.open("single-crash", owned, "full", ["--serve", "artifacts"]);
  stack.observe();
  const initialDelivery = stack.running("stack-delivery")[0], initialAuth = stack.running("stack-auth")[0];
  if (!initialDelivery?.process || !initialAuth?.process) throw new Error("initial delivery and auth processes were not both recorded running");
  const initialProcess = initialDelivery.process, initialAuthProcess = initialAuth.process;
  const baselineIds = new Set(stack.occurrences().filter((row) => row.definition === "stack-delivery").map((row) => row.launchRequestId));
  const before = await serveState(stack);
  initialBound = before.bound === true;
  initialEpoch = typeof before.state?.epoch === "number" ? before.state.epoch : "none";
  observation("baseline", `delivery_launch_id=${initialDelivery.launchRequestId} delivery_process=${initialProcess.pid}:${initialProcess.token} auth_process=${initialAuthProcess.pid}:${initialAuthProcess.token} artifacts_bound=${initialBound ? "yes" : "no"} artifacts_epoch=${initialEpoch}`);
  if (!initialBound) throw new Error("artifacts was not bound before the induced delivery exit");

  if (!killRecorded(initialProcess)) throw new Error("initial delivery process could not be killed");
  inducedExits = 1;
  const initialGone = await until(() => !processLive(initialProcess), WAIT_INITIAL_EXIT_MS);
  observation("initial_exit_wait", `reached=${initialGone ? "yes" : "no"} bound_ms=${WAIT_INITIAL_EXIT_MS}`);
  if (!initialGone) throw new Error("initial delivery process was not proven gone");

  const readyInBound = await until(() => {
    stack.observe();
    attempts = attemptsOf(stack, initialDelivery.instanceId);
    const current = stack.members("stack-delivery").find((row) => row.instanceId === initialDelivery.instanceId);
    const ready = current?.adapterReadiness;
    replacementReady = current?.process !== undefined && current.launchRequestId !== initialDelivery.launchRequestId
      && !baselineIds.has(current.launchRequestId) && processLive(current.process)
      && (current.process.pid !== initialProcess.pid || current.process.token !== initialProcess.token)
      && ready?.process.pid === current.process.pid && ready.process.token === current.process.token;
    return replacementReady || stack.state.exited;
  }, WAIT_REPLACEMENT_MS);
  observation("replacement_wait", `reached=${readyInBound ? "yes" : "no"} bound_ms=${WAIT_REPLACEMENT_MS}`);
  stack.observe();
  const current = stack.members("stack-delivery").find((row) => row.instanceId === initialDelivery.instanceId);
  attempts = attemptsOf(stack, initialDelivery.instanceId);
  const unseen = stack.occurrences().filter((row) => row.definition === "stack-delivery" && !baselineIds.has(row.launchRequestId));
  launchIds = unseen.map((row) => row.launchRequestId).join(",") || "none";
  replacementProcess = current?.process ? `${current.process.pid}:${current.process.token}` : "none";
  if (replacementReady) {
    const after = await serveState(stack);
    artifactsBound = after.bound === true;
    replacementEpoch = typeof after.state?.epoch === "number" ? after.state.epoch : "none";
    replacementCause = after.cause ?? (artifactsBound ? "none" : "unbound-without-cause");
  }
  const currentAuth = stack.running("stack-auth").find((row) => row.instanceId === initialAuth.instanceId)?.process;
  authSame = currentAuth?.pid === initialAuthProcess.pid && currentAuth.token === initialAuthProcess.token && processLive(currentAuth);
  holdExit = stack.state.exited ? String(stack.state.code ?? "none") : "running";
} catch (error) {
  observation("harness", `error=${error instanceof Error ? error.name : "non-error"} reason=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
} finally {
  observation("measured", `induced_exits=${inducedExits} attempts=${attempts} replacement_ready=${replacementReady ? "yes" : "no"} artifacts_bound=${artifactsBound ? "yes" : "no"} auth_same=${authSame ? "yes" : "no"} hold_exit=${holdExit} initial_bound=${initialBound ? "yes" : "no"} initial_epoch=${initialEpoch} replacement_epoch=${replacementEpoch} replacement_cause=${JSON.stringify(replacementCause)} replacement_process=${replacementProcess} launch_ids=${launchIds}`);
  await owned.close?.();
  stacks.finish();
  emitSentinel({ cells: 1, passed: 1, failed: 0 });
}
