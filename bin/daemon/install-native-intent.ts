import { createHash } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { writeSecretFileCreateOnly } from "@cotal-ai/core/secret-fs";
import { acquireLockAsync } from "@cotal-ai/core/advisory-lock";
import { CommandFailure, readLocalRecordSource } from "@cotal-ai/workspace/local-observation";
import { readReceipt, writeReceipt } from "./install-receipt.js";
import type { NativePlan, NativeService, UnitReceipt } from "./install.js";

type State = { readonly state: string };
const intentFile = (paths: State) => join(paths.state, "service-install.json");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const changed = () => new CommandFailure("refused", "CONFLICT", "The unfinished background service setup could not be verified. Nothing was changed.");

export function pendingNativeInstall(paths: State, platform = process.platform) {
  if (platform !== "darwin" && platform !== "win32") return undefined;
  const bytes = readLocalRecordSource(intentFile(paths), 128 * 1024, true);
  if (!bytes) return undefined;
  const intent = JSON.parse(bytes.toString("utf8")) as { v?: number; source?: string; receipt?: UnitReceipt; user?: string; restart?: string; wantedBy?: string } | null;
  const receipt = intent?.receipt;
  if (intent?.v !== 1 || typeof intent.source !== "string" || receipt?.v !== 1 || typeof receipt.unit !== "string" ||
      typeof receipt.unitPath !== "string" || !isAbsolute(receipt.unitPath) || typeof receipt.installedAt !== "string" ||
      typeof intent.user !== "string" || typeof intent.restart !== "string" || typeof intent.wantedBy !== "string") throw changed();
  const source = Buffer.from(intent.source, "base64");
  if (!source.length || source.length > 64 * 1024 || digest(source) !== receipt.unitSha256) throw changed();
  return { receipt, user: intent.user, restart: intent.restart, wantedBy: intent.wantedBy, key: digest(bytes) };
}

export function installNativeSource(paths: State, service: NativeService, plan: NativePlan, receipt: UnitReceipt): void {
  const { user, restart, wantedBy } = plan;
  writeSecretFileCreateOnly(intentFile(paths), JSON.stringify({ v: 1, receipt, user, restart, wantedBy, source: plan.bytes.toString("base64") }));
  service.publish(plan);
  writeReceipt(paths, receipt);
  service.register(plan);
  rmSync(intentFile(paths));
}

export function finishNativeInstall(paths: State, home: string | undefined, service: NativeService, verify: (receipt: UnitReceipt) => void, expected?: string) {
  const intent = pendingNativeInstall(paths, service.mechanism === "launchd-agent" ? "darwin" : "win32");
  if (!intent || expected !== undefined && intent.key !== expected) throw changed();
  const { receipt } = intent;
  if (receipt.daemonHome !== home || receipt.mechanism !== service.mechanism) throw changed();
  const saved = readReceipt(paths);
  if (saved && !Object.entries(receipt).every(([key, value]) => JSON.stringify(saved[key as keyof UnitReceipt]) === JSON.stringify(value))) throw changed();
  if (!lstatSync(receipt.unitPath, { throwIfNoEntry: false }) && !saved) {
    // The create-only publication never happened; the normal installer will plan a fresh install.
    rmSync(intentFile(paths));
    return;
  }
  verify(receipt);
  if (!saved) writeReceipt(paths, receipt);
  service.finishInstall(receipt);
  rmSync(intentFile(paths));
  return intent;
}

export async function resumeNativeInstall(paths: State, finish: () => void, expected?: string): Promise<void> {
  if (expected === undefined && !pendingNativeInstall(paths)) return;
  const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
  try { if (expected !== undefined || pendingNativeInstall(paths)) finish(); }
  finally { lock.release(); }
}
