import { readFileSync } from "node:fs";
import { awaitDeadDeliveryLease, deliveryLeaseHolderFor, LEASE_TTL_MS, rejectionText } from "@cotal-ai/core";
import { canonicalRoot, protectedCredentialReference, resolveNativeServiceTarget, type ServiceDefinitionInput } from "@cotal-ai/workspace";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { observeServiceProcess, serviceInstanceStore, serviceInstances, type ServiceInstanceSnapshot } from "./service-instances.js";
import { retainedStopRequest, stopProcessService } from "./service-process.js";
import { readRelaunchRecord } from "./stack-relaunch-record.js";
import { readStackJournal, STACK_DEFINITION, type StackJournal } from "./stack-journal.js";
import { bootstrapControllerServedEndpoints } from "./served-endpoint-bootstrap.js";

export interface DeliveryPredecessor {
  instanceId: string;
  launchRequestId: string;
  definitionRevision: string;
  process: { pid: number; token: string };
  credsPath: string;
  creds: string;
  holder: string;
  server: string;
  tls: boolean;
}

const sameProcess = (a: { pid: number; token: string } | undefined, b: { pid: number; token: string } | undefined) => a !== undefined && b !== undefined && a.pid === b.pid && a.token === b.token;

/** Freeze the exact dead delivery launch and credential whose lease may remain. A failed replacement
 * is accepted only when it is the last launch charged by this hold. */
export function captureDeliveryPredecessor(root: string, space: string, held: StackJournal, recordPath: string): DeliveryPredecessor | undefined {
  const journal = readStackJournal(root)?.journal;
  const member = journal?.members.find((row) => row.role === "delivery");
  const definition = serviceDefinitionStore(space).read(STACK_DEFINITION.delivery);
  if (!journal || journal.operation.id !== held.operation.id || journal.operation.phase !== held.operation.phase || !member?.instanceId || !member.process || !definition) return undefined;
  const value = serviceInstances(space, STACK_DEFINITION.delivery).find((row) => row.name === member.instanceId)?.record.value;
  const launch = definition.record.value.launch, read = value ? readRelaunchRecord(recordPath, value.instanceId) : undefined;
  const initial = value !== undefined && sameProcess(value.process, member.process);
  const retried = value !== undefined && read?.kind === "record" && read.record.attempts.at(-1)?.launchRequestId === value.launchRequestId;
  if (!value?.process || value.definitionRevision !== definition.record.revision || !initial && !retried || retainedStopRequest(value)
    || !["gone", "previous-boot", "foreign-pid"].includes(observeServiceProcess(value))
    || launch.type !== "adapter" || typeof launch.options.root !== "string" || canonicalRoot(launch.options.root) !== canonicalRoot(root)
    || typeof launch.options.creds !== "string") return undefined;
  protectedCredentialReference(launch.options.creds);
  const creds = readFileSync(launch.options.creds, "utf8");
  const target = resolveNativeServiceTarget(root, space, typeof launch.options.server === "string" ? launch.options.server : undefined);
  return { instanceId: value.instanceId, launchRequestId: value.launchRequestId, definitionRevision: value.definitionRevision,
    process: value.process, credsPath: launch.options.creds, creds, holder: deliveryLeaseHolderFor(creds), server: target.server, tls: target.tlsRequired };
}

/** The complete predecessor binding still holds when admission is rerun under the stack lock. */
export function matchesDeliveryPredecessor(value: { instanceId: string; launchRequestId: string; definitionRevision: string; process?: { pid: number; token: string } },
  launch: ServiceDefinitionInput["launch"], predecessor: DeliveryPredecessor): boolean {
  if (value.instanceId !== predecessor.instanceId || value.launchRequestId !== predecessor.launchRequestId
    || value.definitionRevision !== predecessor.definitionRevision || !sameProcess(value.process, predecessor.process)
    || launch.type !== "adapter" || launch.options?.creds !== predecessor.credsPath) return false;
  try {
    protectedCredentialReference(predecessor.credsPath);
    return deliveryLeaseHolderFor(readFileSync(predecessor.credsPath, "utf8")) === predecessor.holder;
  } catch { return false; }
}

export function awaitDeliveryPredecessorLease(predecessor: DeliveryPredecessor, space: string, aborted: () => boolean, onWait: (ms: number) => void) {
  return awaitDeadDeliveryLease({ servers: predecessor.server, space, creds: predecessor.creds, tls: predecessor.tls,
    deadHolder: predecessor.holder, ttlMs: LEASE_TTL_MS, aborted, onWait });
}

function exactReadyReplacement(space: string, started: ServiceInstanceSnapshot): ServiceInstanceSnapshot | undefined {
  const current = serviceInstanceStore(space).read(started.name);
  const expected = started.record.value, value = current?.record.value, process_ = value?.process, ready = value?.adapterReadiness;
  if (!current || value?.launchRequestId !== expected.launchRequestId || value.definitionRevision !== expected.definitionRevision || !sameProcess(process_, expected.process)
    || value.state !== "running" || !process_ || !ready || !sameProcess(ready.process, process_) || observeServiceProcess(value) !== "running") return undefined;
  return current;
}

async function stopFailedBootstrap(space: string, definition: ServiceDefinitionSnapshot, started: ServiceInstanceSnapshot): Promise<string | undefined> {
  const current = exactReadyReplacement(space, started);
  if (!current) return "the replacement changed or stopped before its failed bootstrap could be cleaned up";
  try {
    const stopped = await stopProcessService(definition, current), value = stopped.instance.record.value;
    if (value.launchRequestId !== started.record.value.launchRequestId || !sameProcess(value.process, started.record.value.process)
      || value.state !== "stopped" || !value.processStop || !sameProcess(value.processStop.process, started.record.value.process))
      return "the exact replacement did not retain a confirmed stop receipt";
    return undefined;
  } catch (error) { return rejectionText(error); }
}

/** Bind served endpoints from the controller signer, then recheck the same live ready replacement.
 * On failure, stop only that exact replacement and return the terminal diagnosis. */
export async function finishDeliveryReplacement(root: string, space: string, definition: ServiceDefinitionSnapshot, started: ServiceInstanceSnapshot): Promise<string | undefined> {
  const launch = definition.record.value.launch;
  if (launch.type !== "adapter") return undefined;
  const serve = Array.isArray(launch.options.serve) ? launch.options.serve.filter((name): name is string => typeof name === "string") : [];
  if (!serve.length) return undefined;
  if (!exactReadyReplacement(space, started)) return "The delivery replacement changed before its served endpoints could be registered; auth remains unavailable and the foreground hold is ending.";
  let failure: string | undefined;
  try {
    const target = resolveNativeServiceTarget(root, space, typeof launch.options.server === "string" ? launch.options.server : undefined);
    await bootstrapControllerServedEndpoints({ root, space, server: target.server, serve, tls: target.tlsRequired });
    if (exactReadyReplacement(space, started)) return undefined;
    failure = `The delivery replacement changed after binding ${serve.join(", ")}.`;
  } catch (error) { failure = `The delivery replacement could not bind ${serve.join(", ")}: ${rejectionText(error)}.`; }
  if (!failure) return "The delivery replacement did not establish its served endpoints; auth remains unavailable and the foreground hold is ending.";
  const cleanup = await stopFailedBootstrap(space, definition, started);
  const suffix = cleanup ? ` Cleanup was not confirmed: ${cleanup}.` : " The exact replacement was stopped.";
  return `${failure}${suffix} Auth remains unavailable and the foreground hold is ending.`;
}
