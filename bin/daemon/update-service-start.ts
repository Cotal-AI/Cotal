import { logicalExecutionEntry, readUpdateRecovery, recordUpdateActivation, writeUpdateRecovery, type ServiceDown, type UpdateAdmission } from "@cotal-ai/workspace";
import { queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { daemonServeArgv, repairMissingInstalledProgram } from "./install.js";
import type { DaemonStatus, HostedManager } from "./protocol.js";
import { sourceDigest } from "./service-repair.js";
import { observeService, recordedDefinition, type ServiceSeen } from "./update-service-down.js";

const sentence = (text: string) => { const line = text.trim().replace(/[.;]$/, ""); return `${line[0]?.toUpperCase() ?? ""}${line.slice(1)}.`; };
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).trim().replace(/[.;]$/, "");

/** What is left to do when the service answers with the new version. Nothing when every space that it runs does. */
export function spacesLeft(version: string, managers: readonly HostedManager[]): string | undefined {
  const hosted = managers.filter(row => row.pid !== undefined || row.hostingIntent === true || row.state === "refused");
  const down = hosted.filter(row => row.state !== "answering" && !(row.state === "restarting" && row.connection !== undefined));
  if (!down.length) return undefined;
  const each = down.map(row => `${row.space}: ${reasonOf(row.lastRefusal ?? row.reason ?? "the reason isn't known")}.${row.next ? ` ${sentence(row.next)}` : ""}`).join(" ");
  if (down.length === hosted.length) return `${down.length === 1 ? "The only space of the background service doesn't run" : "None of the background service's spaces run"}. The service itself answers, with Cotal ${version}. ${each}`;
  return `The background service runs again, now with Cotal ${version}. ${down.length === 1 ? "One of its spaces doesn't" : `${down.length} of its spaces don't`}. ${each}`;
}

/**
 * What the start of a service that was already down comes to. Returned is what is left to do, if anything is.
 *
 * It throws when a process of the service is there and doesn't answer with the new version. That leads back, as after every other update. A service that is
 * still down is no reason to go back, because the version before didn't start it either. The same holds when nobody can tell.
 */
export function startedAs(version: string, failure: unknown, answer: Pick<DaemonStatus, "version" | "managers"> | undefined, seen: ServiceSeen): string | undefined {
  if (answer?.version === version) return spacesLeft(version, answer.managers ?? []);
  // Somebody turned it off in the meantime, and the wait has said so.
  if (!failure) return undefined;
  if (answer || seen === "process") throw failure;
  return seen === "down" ? `Cotal ${version} is installed, but the background service still doesn't run: ${reasonOf(failure)}. ${sentence((failure as { remedy?: string }).remedy ?? "run `cotal daemon status` to see why")}`
    : `Cotal ${version} is installed. This update couldn't confirm whether the background service runs: ${reasonOf(failure)}. Run \`cotal daemon status\`.`;
}

async function startServiceThatWasDown(down: ServiceDown, version: string, wait: () => Promise<void>): Promise<string | undefined> {
  const paths = daemonPaths(), definition = recordedDefinition(paths);
  if (definition === undefined || sourceDigest(definition) !== down.unitSha256) return `Cotal ${version} is installed. The definition of the background service changed during this update, so the update didn't start the service. Run \`cotal daemon status\`.`;
  let failure: unknown;
  try {
    // A repair that the version before couldn't finish.
    await repairMissingInstalledProgram(paths, undefined, line => console.log(line));
    await wait();
  } catch (error) { failure = error ?? new Error("unknown"); }
  const reply = await queryDaemon({ paths, timeoutMs: 5_000 }).catch(() => undefined), answer = reply?.ok ? reply.result : undefined;
  const seen = reply ? "process" : failure ? (await observeService(paths, () => daemonServeArgv(undefined))).seen : "unknown";
  const left = startedAs(version, failure, answer, seen);
  if (!left && answer?.version === version) console.log(`The background service runs again, now with Cotal ${version}.`);
  return left;
}

/** The last step of the new version in an update whose service was already down before it. Everything else has succeeded by now. */
export async function settleServiceDown(admission: Extract<UpdateAdmission, { disposition: "deferred" }>, down: ServiceDown, version: string, wait: () => Promise<void>): Promise<void> {
  // The deferral only kept the updater from the service. A later update starts it as usual.
  const entry = logicalExecutionEntry();
  if (entry) recordUpdateActivation(entry, version);
  const left = await startServiceThatWasDown(down, version, wait), recovery = readUpdateRecovery();
  if (left) console.log(left);
  if (left && down.parentReports && recovery) writeUpdateRecovery({ ...recovery, admission: { ...admission, serviceDown: { ...down, left: true } } });
}

/** The updater's part. The new version has printed what is left to do and why. This line is also kept as the result of the update, so it holds no error text. */
export function serviceDownLeft(version: string): string | undefined {
  const admission = readUpdateRecovery()?.admission;
  return admission?.disposition === "deferred" && admission.serviceDown?.left ? `Cotal ${version} is installed, but something is left to do for the background service. Run \`cotal daemon status\`.` : undefined;
}
