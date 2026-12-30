import { join } from "node:path";
import { lstatSync, rmSync } from "node:fs";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { codeSpan, CommandFailure, shellPath } from "@cotal-ai/workspace";
import { readLocalRecordSource } from "@cotal-ai/workspace/local-observation";
import type { DaemonPaths } from "./endpoint.js";
import { daemonCommandCopy } from "./guidance.js";
import { readReceipt } from "./install-receipt.js";
import type { UnitReceipt } from "./install.js";
import { safeDiagnostic } from "./manager-unit-log.js";

export class WorkerLaunchFailure extends Error {
  constructor(readonly reason: string) {
    super(`Could not launch the daemon worker with the systemd user manager: ${reason}`);
  }
}

type State = Pick<DaemonPaths, "state">;
/** `service` marks a service that ended before it had a worker. `at` is the time of the failed start. */
type Report = { state: "failed" | "recovered"; reason: string; next?: string; service?: true; at?: number };
const reportFile = (paths: State) => join(paths.state, "worker-startup.json");

export function readWorkerStartup(paths: State, receipt: UnitReceipt): Report | undefined {
  try {
    const bytes = readLocalRecordSource(reportFile(paths), 8192, true);
    if (!bytes) return;
    const { unit, installedAt, state, reason, next, service, at } = JSON.parse(bytes.toString("utf8"));
    if (unit === receipt.unit && installedAt === receipt.installedAt && (state === "failed" || state === "recovered") &&
        typeof reason === "string" && /^\P{C}{1,500}$/u.test(reason)) return {
      state, reason,
      ...(typeof next === "string" && /^\P{C}{1,1000}$/u.test(next) ? { next } : {}),
      ...(service === true ? { service } : {}),
      ...(typeof at === "number" ? { at } : {}),
    };
  } catch { /* Diagnostics never replace the daemon's actual status. */ }
}

function saveReport(paths: State, choose: (previous: Report | undefined) => Report | "clear" | undefined): void {
  try {
    const receipt = readReceipt(paths);
    if (!receipt || (receipt.mechanism ?? "systemd-user") !== "systemd-user") return;
    const report = choose(readWorkerStartup(paths, receipt));
    if (report === "clear") rmSync(reportFile(paths), { force: true });
    else if (report) writeSecretFileAtomic(reportFile(paths), JSON.stringify({ unit: receipt.unit, installedAt: receipt.installedAt, ...report }));
    if (report !== "clear" && report?.state === "recovered") process.stderr.write(`daemon: worker started after an earlier launch failure: ${report.reason}\n`);
  } catch { process.stderr.write("daemon: could not save the worker startup report\n"); }
}

export function recordWorkerStartup(paths: State, failure?: WorkerLaunchFailure): void {
  saveReport(paths, previous => failure ? { state: "failed", reason: failure.reason, at: Date.now() }
    : previous?.state === "recovered" || previous?.service ? "clear"
    : previous && { state: "recovered", reason: previous.reason });
}

/** The path that a refused program start names, when this account owns it and gave others write access to it.
 *  A link's own mode means nothing, and chmod would follow it. */
export function openEntry(error: string): string | undefined {
  const path = /^unprotected execution entry: (\/\P{C}+)$/u.exec(error)?.[1];
  if (!path) return;
  try {
    const info = lstatSync(path);
    if (!info.isSymbolicLink() && (info.mode & 0o022) !== 0 && info.uid === process.getuid?.()) return path;
  } catch { /* A path that can't be read gets no command. */ }
}

/** Keep why the service ended before it had a worker, for the command that waits for its start. */
export function recordServiceStartFailure(paths: State, error: unknown, home?: string): void {
  const text = error instanceof Error ? error.message : String(error), open = openEntry(text);
  // The check stops at the first entry that others can change, so the command covers everything below it.
  const said = open
    ? { reason: "other accounts can change Cotal's program files, and it only runs a program that no other account can change", next: `Run ${codeSpan(`chmod -R go-w ${shellPath(open)}`)}, then ${codeSpan(daemonCommandCopy("start", home))}.` }
    : { reason: safeDiagnostic(text).replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, 500) || "unknown error", ...(error instanceof CommandFailure && error.remedy ? { next: error.remedy } : {}) };
  saveReport(paths, () => ({ state: "failed", service: true, at: Date.now(), ...said }));
}

export const serviceLogCommand = (unit: string) => `inspect the service with ${codeSpan(`journalctl --user --unit ${unit} --no-pager`)}`;

/** Why the service did not start, as it recorded it itself, and the next step. `since` leaves out an earlier start. */
export function reportedStartFailure(paths: State, receipt: UnitReceipt | undefined, since = 0): { message: string; remedy: string } | undefined {
  const report = receipt && readWorkerStartup(paths, receipt);
  if (!receipt || report?.state !== "failed" || (report.at ?? 0) < since) return;
  return {
    message: `The background service ${report.service ? "did not start" : "could not start its worker"}: ${report.reason}.`,
    remedy: report.next ?? serviceLogCommand(receipt.unit),
  };
}

/** The failure of a start submitted at `began`, when the service recorded its own reason since then. */
export function toldStartFailure(paths: State, unit: string, began: number): CommandFailure | undefined {
  const told = reportedStartFailure(paths, readReceipt(paths), began);
  return told && new CommandFailure("unknown", "OPERATION_UNKNOWN", told.message, { target: { unit, operation: "start" }, remedy: told.remedy });
}
