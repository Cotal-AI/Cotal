import { join } from "node:path";
import { rmSync } from "node:fs";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { readLocalRecordSource } from "@cotal-ai/workspace/local-observation";
import type { DaemonPaths } from "./endpoint.js";
import { readReceipt } from "./install-receipt.js";
import type { UnitReceipt } from "./install.js";

export class WorkerLaunchFailure extends Error {
  constructor(readonly reason: string) {
    super(`Could not launch the daemon worker with the systemd user manager: ${reason}`);
  }
}

type Report = { state: "failed" | "recovered"; reason: string };
const reportFile = (paths: DaemonPaths) => join(paths.state, "worker-startup.json");

export function readWorkerStartup(paths: DaemonPaths, receipt: UnitReceipt): Report | undefined {
  try {
    const bytes = readLocalRecordSource(reportFile(paths), 1024, true);
    if (!bytes) return;
    const { unit, installedAt, state, reason } = JSON.parse(bytes.toString("utf8"));
    if (unit === receipt.unit && installedAt === receipt.installedAt && (state === "failed" || state === "recovered") &&
        typeof reason === "string" && /^[\x20-\x7e]{1,200}$/.test(reason)) return { state, reason };
  } catch { /* Diagnostics never replace the daemon's actual status. */ }
}

export function recordWorkerStartup(paths: DaemonPaths, failure?: WorkerLaunchFailure): void {
  try {
    const receipt = readReceipt(paths);
    if (!receipt || (receipt.mechanism ?? "systemd-user") !== "systemd-user") return;
    const previous = readWorkerStartup(paths, receipt);
    if (!failure && previous?.state === "recovered") {
      rmSync(reportFile(paths), { force: true });
      return;
    }
    const report: Report | undefined = failure ? { state: "failed", reason: failure.reason }
      : previous?.state === "failed" ? { state: "recovered", reason: previous.reason } : undefined;
    if (!report) return;
    writeSecretFileAtomic(reportFile(paths), JSON.stringify({ unit: receipt.unit, installedAt: receipt.installedAt, ...report }));
    if (report.state === "recovered") process.stderr.write(`daemon: worker started after an earlier launch failure: ${report.reason}\n`);
  } catch { process.stderr.write("daemon: could not save the worker startup report\n"); }
}
