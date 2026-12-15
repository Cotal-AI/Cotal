import { lstatSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { CommandFailure, readLocalRecordSource } from "@cotal-ai/workspace/local-observation";
import type { DaemonPaths } from "./endpoint.js";
import type { UnitReceipt } from "./install.js";

/** Where the receipt lives: beside the lifetime lock, in this daemon's own state directory. */
export function unitReceiptFile(paths: Pick<DaemonPaths, "state">): string {
  return join(paths.state, "service-unit.json");
}

export function writeReceipt(paths: Pick<DaemonPaths, "state">, receipt: UnitReceipt): void {
  writeSecretFileAtomic(unitReceiptFile(paths), `${JSON.stringify(receipt)}\n`);
}

export class InvalidServiceReceipt extends CommandFailure {
  constructor() {
    super("refused", "CONFLICT", "Cotal couldn't read its background service record.", {
      native: { code: "SERVICE_RECORD_UNREADABLE" },
      remedy: "run `cotal daemon repair` to check the background service record",
    });
  }
}

/** Only a missing file is absent. */
export function readReceipt(paths: Pick<DaemonPaths, "state">): UnitReceipt | undefined {
  let o: unknown;
  try {
    const bytes = readLocalRecordSource(unitReceiptFile(paths), 64 * 1024);
    if (!bytes) return undefined;
    o = JSON.parse(bytes.toString("utf8"));
  } catch { throw new InvalidServiceReceipt(); }
  if (!o || typeof o !== "object") throw new InvalidServiceReceipt();
  const r = o as Record<string, unknown>;
  if (r.v !== 1 || typeof r.unit !== "string" || typeof r.unitPath !== "string" || typeof r.unitSha256 !== "string" || typeof r.installedAt !== "string") throw new InvalidServiceReceipt();
  if (r.mechanism !== undefined && r.mechanism !== "systemd-user" && r.mechanism !== "launchd-agent" && r.mechanism !== "scheduled-task") throw new InvalidServiceReceipt();
  const omitted = Array.isArray(r.omittedRelativePathEntries) && r.omittedRelativePathEntries.every((item): item is string => typeof item === "string" && item.length > 0)
    ? r.omittedRelativePathEntries
    : undefined;
  return { v: 1, ...(r.mechanism !== undefined ? { mechanism: r.mechanism } : {}), unit: r.unit, unitPath: r.unitPath, unitSha256: r.unitSha256, installedAt: r.installedAt, ...(typeof r.daemonHome === "string" ? { daemonHome: r.daemonHome } : {}), ...(omitted?.length ? { omittedRelativePathEntries: omitted } : {}) };
}

/** Prove the damaged record can be restored without relying on anything it contains. */
export function damagedReceiptRecovery(paths: DaemonPaths, checkState: () => void, verify: () => UnitReceipt | undefined): UnitReceipt | undefined {
  try { readReceipt(paths); return undefined; }
  catch (error) { if (!(error instanceof InvalidServiceReceipt)) throw error; }
  checkState();
  const file = lstatSync(unitReceiptFile(paths));
  if (!file.isFile() || (process.platform !== "win32" && file.uid !== process.getuid!())) return undefined;
  return verify();
}

export function restoreDamagedReceipt(paths: DaemonPaths, digest: string, verify: () => UnitReceipt | undefined, claim: (file: string) => { release(): void }): void {
  const lock = claim(join(paths.state, "service-repair.lock"));
  try {
    const receipt = verify();
    if (!receipt || receipt.unitSha256 !== digest) throw new CommandFailure("refused", "CONFLICT", "The background service changed since Repair checked it. Nothing was changed.", { native: { code: "PLAN_CHANGED" } });
    writeReceipt(paths, receipt);
  } finally { lock.release(); }
}
